"""Streaming torrent engine built on libtorrent (genuine, unmodified client identity).

POST /add?idx=<file index>[&peer=host:port]   body = .torrent bytes   -> adds torrent, only wanted file downloads
GET  /stream/<infohash>/<idx>/<name>          HTTP Range streaming; the pieces the player is reading are
                                              given download deadlines, so seeking jumps the queue
GET  /status                                  JSON for debugging

Listens on 127.0.0.1 only. The passkeyed tracker URLs stay inside this process.
"""
import collections
import json
import os
import select
import socket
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
BLOCK = 16 * 1024              # BitTorrent's transfer unit, a piece arrives as many of these
PARTIAL = os.environ.get('ENGINE_PARTIAL', '1') != '0'   # at a start or seek, play data before its piece is checked
ZEROS = bytes(512)             # a run like this in an unfinished piece may be a write that has not landed yet
TUNE = {'window_mb': float(os.environ.get('ENGINE_WINDOW_MB', '8')), 'dl_step_ms': 300, 'bg_prio': 1,
        'buffer_mb': float(os.environ.get('ENGINE_BUFFER_MB', '512'))}  # adjustable at runtime via POST /tune
STALL_SECONDS = 180            # give up on a connection if no piece arrives for this long
START_BYTES = 8 * 1024 * 1024  # what a player needs at hand to start from a position (first play, seek)
IDLE_GRACE = 3                 # seconds without a reader before downloading stops; players reconnect constantly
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
    'alert_mask': lt.alert.category_t.error_notification | lt.alert.category_t.storage_notification,
})  # peer id and user agent stay at libtorrent's defaults
tors = {}      # '<infohash>:<file index>' -> Tor (a season pack can be played from several files)
handles = {}   # infohash -> libtorrent handle, shared by the Tors of one torrent
tors_lock = threading.Lock()


def log(*a):
    print('[engine]', time.strftime('%H:%M:%S'), *a, file=sys.stderr, flush=True)


STATE = os.path.join(DL, '.state'); os.makedirs(STATE, exist_ok=True)


recent = collections.OrderedDict()     # (infohash, piece) -> its bytes, or None if reading it failed
recent_cv = threading.Condition()


def piece_data(h, piece):
    """A checked piece, from libtorrent itself. The file on disk can lag behind what libtorrent holds."""
    key = (str(h.info_hashes().v1), piece)
    with recent_cv:
        if recent.get(key) is None:
            recent.pop(key, None)
            h.read_piece(piece)
            recent_cv.wait_for(lambda: key in recent, timeout=15)
        else:
            recent.move_to_end(key)
        return recent.get(key)


def pump_alerts():
    saved = time.time()
    while True:
        ses.wait_for_alert(500)
        for a in ses.pop_alerts():
            if isinstance(a, lt.read_piece_alert):
                with recent_cv:
                    recent[(str(a.handle.info_hashes().v1), a.piece)] = None if a.error.value() else bytes(a.buffer)
                    while len(recent) > 4:
                        recent.popitem(last=False)
                    recent_cv.notify_all()
            elif isinstance(a, lt.save_resume_data_alert):
                try:
                    with open(os.path.join(STATE, str(a.handle.info_hashes().v1) + '.resume'), 'wb') as f:
                        f.write(lt.write_resume_data_buf(a.params))
                except Exception as e:  # noqa: BLE001
                    log('resume save failed', e)
        if time.time() - saved >= 20:
            saved = time.time()
            with tors_lock:
                hs = [t.h for t in tors.values()]
            for h in hs:
                try: h.save_resume_data(lt.torrent_handle.save_info_dict)
                except Exception: pass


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
        self.readers = {}      # connection id -> what that request is doing
        self.idle_timer = None
        self.lock = threading.Lock()

    def _window(self):
        """How many pieces ahead of a reader get deadlines."""
        return max(3, int(TUNE['window_mb'] * (1 << 20)) // self.plen)

    def _index_pieces(self):
        """Where an mkv keeps its index: the end of the file. Players read it before showing anything."""
        tail = (self.off + self.size - min(self.size, 1 << 20)) // self.plen
        return range(tail, self.last + 1)

    def _urgent(self, r):
        """The pieces a request needs before a player can start from where it asked."""
        end = max(r['pos'], min(r['start'] + START_BYTES, self.off + self.size) - 1)
        return list(range(r['piece'], end // self.plen + 1))

    def arrived(self, at):
        """Bytes usable right now from torrent position `at` in a piece that is still downloading."""
        piece, offset = divmod(at, self.plen)
        for p in self.h.get_download_queue():
            if p['piece_index'] == piece:
                blocks, n = p['blocks'], offset // BLOCK
                while n < len(blocks) and blocks[n]['state'] == 3:       # 3: written to the file
                    n += 1
                return max(0, n * BLOCK - offset)
        return 0

    def _apply(self):
        """Recompute deadlines and priorities from every active reader."""
        readers = sorted(self.readers.values(), key=lambda r: -r['order'])      # newest request first
        waiting = [r for r in readers if r['blocked'] and r['fresh']]           # still starting, and short of data
        ordered = []
        for r in waiting or readers:
            ahead = self._urgent(r) if waiting else range(r['piece'], min(r['piece'] + self._window(), self.last + 1))
            ahead = list(ahead)
            if r['opening']:                                # asked for from the very start: the index is next
                ahead[1:1] = self._index_pieces()
            ordered += [pc for pc in ahead if pc not in ordered and not self.h.have_piece(pc)]

        # While a player waits to start or after a seek, everything goes to the pieces it is waiting for: pieces are
        # large (up to 16 MB) and none can be played until it is complete. Otherwise a capped buffer ahead of each
        # reader is also wanted, so a played title never downloads whole by itself.
        keep = set()
        if not waiting:
            bufp = max(2, (int(TUNE['buffer_mb']) << 20) // self.plen)
            for r in readers:
                keep.update(range(r['piece'], min(r['piece'] + bufp, self.last) + 1))
            keep.update(range(max(self.first, self.last - 1), self.last + 1))  # mkv index at the end

        prios = [0] * (self.last - self.first + 1)
        for pc in keep:
            prios[pc - self.first] = int(TUNE['bg_prio'])
        for pc in ordered:
            prios[pc - self.first] = 7
        self.h.prioritize_pieces([(self.first + i, p) for i, p in enumerate(prios)])
        self.h.clear_piece_deadlines()
        for k, pc in enumerate(ordered):
            self.h.set_piece_deadline(pc, 300 + k * int(TUNE['dl_step_ms']))

    def update(self, cid, pos, sent, blocked):
        """A request is at torrent byte `pos`, has been sent `sent` bytes, and is or is not waiting for data."""
        piece, fresh = pos // self.plen, sent < START_BYTES
        with self.lock:
            if self.idle_timer:
                self.idle_timer.cancel()
                self.idle_timer = None
            r = self.readers.get(cid)
            new = r is None
            if new:
                r = self.readers[cid] = {'order': time.monotonic(), 'applied': None}
            r.update(pos=pos, piece=piece, start=pos - sent, opening=pos - sent == self.off)
            step = 1 if blocked else max(1, self._window() // 2)
            was = r['applied']
            if was and was[1:] == (fresh, blocked) and 0 <= piece - was[0] < step:
                return
            r.update(fresh=fresh, blocked=blocked, applied=(piece, fresh, blocked))
            self._apply()
        if new:
            st = self.h.status()
            if st.num_peers == 0 and st.state in (lt.torrent_status.finished, lt.torrent_status.seeding):
                self.h.force_reannounce()          # nothing left to fetch had dropped every peer: ask the tracker again

    def drop(self, cid):
        with self.lock:
            if self.readers.pop(cid, None) is None:
                return
            if self.readers:
                self._apply()
            else:
                self.idle_timer = threading.Timer(IDLE_GRACE, self._stop)
                self.idle_timer.daemon = True
                self.idle_timer.start()

    def _stop(self):
        """Nobody is watching: stop downloading. Data already fetched stays on disk."""
        with self.lock:
            if not self.readers:
                self.h.clear_piece_deadlines()
                self.h.prioritize_pieces([(pc, 0) for pc in range(self.first, self.last + 1)])


def want_file(h, idx, pieces):
    """Marks a file as wanted. Without this libtorrent keeps its data in a side file and it cannot be played.
    libtorrent applies it in the background and then resets the piece priorities of every wanted file, which would
    restart earlier episodes of a pack. So wait for it, then put back `pieces`, the priorities to keep."""
    h.file_priority(idx, 4)
    for _ in range(100):
        if h.get_file_priorities()[idx:idx + 1] == [4]:
            break
        time.sleep(0.05)
    h.prioritize_pieces(pieces)


def add(raw, idx, peers):
    ti = lt.torrent_info(lt.bdecode(raw))
    ih = str(ti.info_hashes().v1)
    with tors_lock:
        key = f'{ih}:{idx}'
        if key in tors:
            t = tors[key]
        elif ih in handles:
            want_file(handles[ih], idx, handles[ih].get_piece_priorities())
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
            h.prioritize_files([0] * ti.num_files())     # nothing but the video file being played
            want_file(h, idx, [0] * ti.num_pieces())     # nothing is fetched until a player asks
            handles[ih] = h
            t = Tor(h, ti, idx)
            tors[key] = t
            log('added', ih, ti.name(), f'file {idx}', f'{t.size / 1e9:.2f} GB', f'piece {t.plen}')
    for peer in peers:
        host, port = peer.rsplit(':', 1)
        t.h.connect_peer((host, int(port)))
    return ih, t


def read_arrived(path, pos, n, remaining):
    """Up to `n` bytes of a piece still downloading, or nothing if there is not yet a useful amount.
    Stops short of any run of zeros: waiting for the checked piece is always safe, serving a gap is not."""
    least = min(4 * BLOCK, remaining)
    if n < least:
        return None
    try:
        with open(path, 'rb') as f:
            f.seek(pos)
            data = f.read(n)
    except OSError:
        return None
    gap = data.find(ZEROS)
    if gap >= 0:
        data = data[:gap]
    return data if len(data) >= least else None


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
                done = t.h.file_progress()[t.idx]     # this file only: a season pack is one torrent
                out[ih] = {'name': os.path.basename(t.path), 'state': str(s.state), 'progress': round(done / t.size, 4),
                           'down_kBps': s.download_rate // 1000, 'up_kBps': s.upload_rate // 1000,
                           'peers': s.num_peers, 'seeds': s.num_seeds, 'readers': len(t.readers),
                           'downloaded_mb': round(done / 1e6), 'file_mb': round(t.size / 1e6)}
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
        pos, last_progress = start, time.time()
        t_req, first_logged, waiting_since, flushed = time.time(), False, None, 0
        try:
            while pos <= end:
                pc = (t.off + pos) // t.plen
                have = t.h.have_piece(pc)
                t.update(cid, t.off + pos, pos - start, not have)
                data, at = None, t.off + pos
                if have:
                    whole = piece_data(t.h, pc)
                    if whole is None:
                        log('read failed at', pos)
                        return
                    offset = at - pc * t.plen
                    data = whole[offset:offset + min(CHUNK, end - pos + 1)]
                elif PARTIAL and pos - start < 2 * START_BYTES:   # only to get a player going: it costs speed
                    if time.time() - flushed >= 0.2:       # libtorrent holds arrived blocks in memory until told
                        t.h.flush_cache()
                        flushed = time.time()
                    data = read_arrived(t.path, pos, min(t.arrived(at), CHUNK, end - pos + 1), end - pos + 1)
                if not data:
                    waiting_since = waiting_since or time.time()
                    if self.client_left():
                        return
                    if time.time() - last_progress > STALL_SECONDS:
                        log('stalled at piece', pc)
                        return
                    time.sleep(0.1)
                    continue
                if waiting_since:
                    if time.time() - waiting_since >= 2:
                        log(f'waited {time.time() - waiting_since:.1f}s in piece {pc}  ({t.h.status().download_rate // 1000} kB/s)')
                    waiting_since = None
                self.wfile.write(data)
                if not first_logged:
                    first_logged = True
                    st = t.h.status()
                    log(f'first byte {time.time() - t_req:.1f}s  at {start / 1e6:.0f} MB (piece {pc})  state={st.state} peers={st.num_peers} {st.download_rate // 1000} kB/s')
                pos += len(data)
                last_progress = time.time()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        finally:
            if pos <= end:
                self.close_connection = True       # the response is incomplete, so the connection cannot be reused
            t.drop(cid)

    def client_left(self):
        """True once the player has closed its end. Needed while waiting, when nothing is being written to notice."""
        try:
            readable, _, _ = select.select([self.connection], [], [], 0)
            return bool(readable) and not self.connection.recv(1, socket.MSG_PEEK)
        except OSError:
            return True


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
