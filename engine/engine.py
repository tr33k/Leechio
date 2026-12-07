"""Streaming torrent engine built on libtorrent (genuine, unmodified client identity).

POST /add?idx=<file index>[&peer=host:port]   body = .torrent bytes   -> adds torrent, only wanted file downloads
GET  /stream/<infohash>/<idx>/<name>          HTTP Range streaming; the pieces the player is reading are
                                              given download deadlines, so seeking jumps the queue
GET  /status                                  JSON for debugging

Listens on 127.0.0.1 only. The passkeyed tracker URLs stay inside this process.
"""
import json
import os
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import libtorrent as lt

PORT = int(os.environ.get('ENGINE_PORT', '7100'))
LISTEN = os.environ.get('ENGINE_LISTEN_PORT', '51999')
HERE = os.path.dirname(os.path.abspath(__file__))
DL = os.environ.get('ENGINE_DIR', os.path.join(HERE, 'downloads'))
CHUNK = 2 * 1024 * 1024        # max bytes per write
TUNE = {'window_mb': float(os.environ.get('ENGINE_WINDOW_MB', '8')), 'dl_step_ms': 300, 'bg_prio': 1,
        'buffer_mb': float(os.environ.get('ENGINE_BUFFER_MB', '512'))}  # adjustable at runtime via POST /tune
STALL_SECONDS = 180            # give up on a connection if no piece arrives for this long
MIME = {'mkv': 'video/x-matroska', 'mp4': 'video/mp4', 'm4v': 'video/mp4', 'avi': 'video/x-msvideo',
        'mov': 'video/quicktime', 'webm': 'video/webm', 'ts': 'video/mp2t'}

os.makedirs(DL, exist_ok=True)
ses = lt.session({
    'listen_interfaces': f'0.0.0.0:{LISTEN}',
    'enable_dht': False, 'enable_lsd': False, 'enable_upnp': False, 'enable_natpmp': False,
    'announce_to_all_trackers': True,
    'close_redundant_connections': False,   # keep peers connected when the capped buffer is full, so a later seek has them
    'inactivity_timeout': 3600,
    'request_queue_time': 1,        # measured: shorter queues let an urgent piece (a seek) reach peers sooner
    'max_out_request_queue': 60,
})  # peer id and user agent stay at libtorrent's defaults
tors = {}      # '<infohash>:<file index>' -> Tor (a season pack can be played from several files)
handles = {}   # infohash -> libtorrent handle, shared by the Tors of one torrent
tors_lock = threading.Lock()


def log(*a):
    print('[engine]', *a, file=sys.stderr, flush=True)


STATE = os.path.join(DL, '.state'); os.makedirs(STATE, exist_ok=True)


def pump_alerts():
    n = 0
    while True:
        for a in ses.pop_alerts():
            if isinstance(a, lt.save_resume_data_alert):
                try:
                    with open(os.path.join(STATE, str(a.handle.info_hashes().v1) + '.resume'), 'wb') as f:
                        f.write(lt.write_resume_data_buf(a.params))
                except Exception as e:  # noqa: BLE001
                    log('resume save failed', e)
        n += 1
        if n % 20 == 0:                                  # every ~20 s
            with tors_lock:
                hs = [t.h for t in tors.values()]
            for h in hs:
                try: h.save_resume_data(lt.torrent_handle.save_info_dict)
                except Exception: pass
        time.sleep(1)


threading.Thread(target=pump_alerts, daemon=True).start()


class Tor:
    def __init__(self, h, ti, idx):
        self.h, self.ti, self.idx = h, ti, idx
        fs = ti.files()
        self.off = fs.file_offset(idx)
        self.size = fs.file_size(idx)
        self.path = os.path.join(DL, fs.file_path(idx))
        self.plen = ti.piece_length()
        self.first = self.off // self.plen
        self.last = (self.off + self.size - 1) // self.plen
        self.windows = {}      # connection id -> (first piece, last piece)
        self.hot = set()       # pieces currently boosted
        self.idle_ranges = []  # buffer ranges to keep finishing after the last reader leaves
        self.lock = threading.Lock()

    def _apply(self):
        """Recompute deadlines from every active reader's window."""
        self.h.clear_piece_deadlines()
        want = set()
        for a, b in self.windows.values():
            for k, pc in enumerate(range(a, b + 1)):
                if self.h.have_piece(pc):
                    continue
                self.h.set_piece_deadline(pc, 300 + k * int(TUNE['dl_step_ms']))
                want.add(pc)
        # Capped buffer: only the deadline window (prio 7) and a sliding buffer ahead of each reader are wanted.
        # Everything else stays at 0, so a played title never downloads whole by itself.
        bufp = max(2, (int(TUNE['buffer_mb']) << 20) // self.plen)
        if self.windows:
            self.idle_ranges = [(a, min(a + bufp, self.last)) for a, _ in self.windows.values()]
        keep = set()
        for a, b in self.idle_ranges:
            keep.update(range(a, b + 1))
        keep.update(range(max(self.first, self.last - 1), self.last + 1))      # mkv index at the end
        bg = int(TUNE['bg_prio'])
        prios = [0] * (self.last - self.first + 1)
        for pc in keep:
            prios[pc - self.first] = bg
        for pc in want:
            prios[pc - self.first] = 7
        self.h.prioritize_pieces([(self.first + i, p) for i, p in enumerate(prios)])
        self.hot = want

    def focus(self, cid, piece):
        n = max(3, int(TUNE['window_mb'] * (1 << 20)) // self.plen)
        with self.lock:
            self.windows[cid] = (piece, min(piece + n - 1, self.last))
            self._apply()
        if self.h.status().state in (lt.torrent_status.finished, lt.torrent_status.seeding):
            self.h.force_reannounce()              # buffer had filled while paused: ask the tracker for peers again

    def drop(self, cid):
        with self.lock:
            self.windows.pop(cid, None)
            if not self.windows:                   # nobody is watching: stop downloading (data already fetched stays on disk)
                self.idle_ranges = []
                self.h.clear_piece_deadlines()
                self.h.prioritize_pieces([(pc, 0) for pc in range(self.first, self.last + 1)])
                self.hot = set()
            else:
                self._apply()


def add(raw, idx, peers):
    ti = lt.torrent_info(lt.bdecode(raw))
    ih = str(ti.info_hashes().v1)
    with tors_lock:
        key = f'{ih}:{idx}'
        if key in tors:
            t = tors[key]
        elif ih in handles:
            t = tors[key] = Tor(handles[ih], ti, idx)
            log('added file', ih, ti.name(), f'file {idx}', f'{t.size / 1e9:.2f} GB')
        else:
            rf = os.path.join(STATE, ih + '.resume')
            if os.path.exists(rf):
                with open(rf, 'rb') as f:
                    p = lt.read_resume_data(f.read())
                log('resuming from saved state', ih)
            else:
                p = lt.add_torrent_params()
            p.ti = ti
            p.save_path = DL
            p.flags &= ~lt.torrent_flags.auto_managed   # we decide what runs
            p.flags &= ~lt.torrent_flags.paused
            h = ses.add_torrent(p)
            prios = [0] * ti.num_files()
            prios[idx] = 4                               # only the video file
            h.prioritize_files(prios)
            handles[ih] = h
            t = Tor(h, ti, idx)
            tors[key] = t
            log('added', ih, ti.name(), f'file {idx}', f'{t.size / 1e9:.2f} GB', f'piece {t.plen}')
    for peer in peers:
        host, port = peer.rsplit(':', 1)
        t.h.connect_peer((host, int(port)))
    return ih, t


def read_file(path, pos, n):
    for _ in range(25):  # a just-finished piece may take a moment to be visible on disk
        try:
            with open(path, 'rb') as f:
                f.seek(pos)
                data = f.read(n)
            if len(data) == n and not (n >= 4096 and not any(data[:4096]) and not any(data[-4096:])):
                return data
        except OSError:
            pass
        time.sleep(0.2)
    return None


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *a):
        pass

    def send_json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        u = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(u.query)
        raw = self.rfile.read(int(self.headers.get('content-length', 0)))
        if u.path == '/remove':  # ?hash=<infohash>  removes the torrent AND its downloaded data
            ih = q.get('hash', [''])[0]
            with tors_lock:
                for k in [k for k in tors if k.split(':')[0] == ih]:
                    tors.pop(k)
                h = handles.pop(ih, None)
            if not h:
                return self.send_json({'error': 'unknown'}, 404)
            ses.remove_torrent(h, lt.session.delete_files)
            try: os.remove(os.path.join(STATE, ih + '.resume'))
            except OSError: pass
            return self.send_json({'removed': ih})
        if u.path == '/tune':   # {"window_mb":8,"dl_step_ms":300,"lt":{"whole_pieces_threshold":2}}
            try:
                d = json.loads(raw or b'{}')
                for k in ('window_mb', 'dl_step_ms'):
                    if k in d: TUNE[k] = float(d[k])
                if d.get('lt'): ses.apply_settings(d['lt'])
                return self.send_json({'tune': TUNE})
            except Exception as e:  # noqa: BLE001
                return self.send_json({'error': str(e)}, 400)
        if u.path != '/add':
            return self.send_json({'error': 'not found'}, 404)
        try:
            ih, t = add(raw, int(q.get('idx', ['0'])[0]), q.get('peer', []))
        except Exception as e:  # noqa: BLE001
            log('add failed:', e)
            return self.send_json({'error': str(e)}, 400)
        self.send_json({'infoHash': ih, 'size': t.size, 'pieceLength': t.plen})

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        parts = [urllib.parse.unquote(x) for x in u.path.split('/') if x]
        if u.path == '/status':
            out = {}
            with tors_lock:
                items = list(tors.items())
            for ih, t in items:
                s = t.h.status()
                out[ih] = {'name': os.path.basename(t.path), 'state': str(s.state), 'progress': round(s.progress, 4),
                           'down_kBps': s.download_rate // 1000, 'up_kBps': s.upload_rate // 1000,
                           'peers': s.num_peers, 'seeds': s.num_seeds, 'readers': len(t.windows),
                           'downloaded_mb': round(s.total_done / 1e6), 'file_mb': round(t.size / 1e6)}
            return self.send_json(out)
        if len(parts) >= 3 and parts[0] == 'stream':
            t = tors.get(f'{parts[1]}:{parts[2]}')
            if not t:
                return self.send_json({'error': 'unknown torrent; POST /add first'}, 404)
            return self.stream(t)
        self.send_json({'error': 'not found'}, 404)

    def stream(self, t):
        size = t.size
        start, end, status = 0, size - 1, 200
        rng = self.headers.get('range')
        if rng:
            import re
            m = re.match(r'bytes=(\d*)-(\d*)', rng)
            if m:
                if m.group(1) == '' and m.group(2) != '':
                    start = max(0, size - int(m.group(2)))
                else:
                    start = int(m.group(1) or 0)
                    if m.group(2):
                        end = min(size - 1, int(m.group(2)))
                if start > end or start >= size:
                    self.send_response(416)
                    self.send_header('content-range', f'bytes */{size}')
                    self.send_header('content-length', '0')
                    self.end_headers()
                    return
                status = 206
        ext = t.path.rsplit('.', 1)[-1].lower()
        self.send_response(status)
        self.send_header('content-type', MIME.get(ext, 'application/octet-stream'))
        self.send_header('accept-ranges', 'bytes')
        self.send_header('content-length', str(end - start + 1))
        if status == 206:
            self.send_header('content-range', f'bytes {start}-{end}/{size}')
        self.end_headers()
        if self.command == 'HEAD':
            return

        cid = id(self)
        pos, win, last_progress = start, None, time.time()
        t_req, first_logged = time.time(), False
        try:
            while pos <= end:
                pc = (t.off + pos) // t.plen
                if win is None or pc < win or pc - win >= 4:   # (re)point deadlines at the reader
                    t.focus(cid, pc)
                    win = pc
                if not t.h.have_piece(pc):
                    if time.time() - last_progress > STALL_SECONDS:
                        log('stalled at piece', pc)
                        return
                    time.sleep(0.1)
                    continue
                lp = pc
                while lp + 1 <= t.last and t.h.have_piece(lp + 1) and (lp + 1 - pc) * t.plen < CHUNK:
                    lp += 1
                chunk_end = min((lp + 1) * t.plen - 1 - t.off, end)
                n = chunk_end - pos + 1
                data = read_file(t.path, pos, n)
                if data is None:
                    log('read failed at', pos)
                    return
                self.wfile.write(data)
                if not first_logged:
                    first_logged = True
                    st = t.h.status()
                    log(f'first byte {time.time() - t_req:.1f}s  at {start / 1e6:.0f} MB (piece {pc})  state={st.state} peers={st.num_peers} {st.download_rate // 1000} kB/s')
                pos += n
                last_progress = time.time()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        finally:
            t.drop(cid)


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        # The player closes connections all the time (seeks, retries); that is not an error worth a traceback.
        if isinstance(sys.exc_info()[1], (ConnectionError, TimeoutError)):
            return
        super().handle_error(request, client_address)


if __name__ == '__main__':
    log(f'libtorrent {lt.__version__} | http://127.0.0.1:{PORT} | peers on :{LISTEN} | data {DL}')
    Server(('127.0.0.1', PORT), Handler).serve_forever()
