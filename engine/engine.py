"""Streaming torrent engine built on libtorrent (genuine, unmodified client identity).

POST /add?idx=<file index>[&peer=host:port]   body = .torrent bytes   -> adds torrent, only wanted file downloads
POST /stop|/start|/remove?hash=<infohash>     stop seeding, seed again (ignoring the limits), or delete with data
POST /full|/partial?hash=<infohash>           download the whole torrent, or give that up again
GET  /settings, POST /settings                 seeding limits: upload_kBps, hours, ratio (0 = no limit)
GET  /stream/<infohash>/<idx>/<name>          HTTP Range streaming; the pieces the player is reading are
                                              given download deadlines, so seeking jumps the queue
GET  /status                                  JSON, one entry per torrent

Every torrent stays loaded, and seeds what it has, until it is stopped, deleted or reaches a limit. That holds
across restarts: resume data and a small .json per torrent are kept in <downloads>/.state.

Listens on 127.0.0.1 only. The passkeyed tracker URLs stay inside this process.
"""
import collections
import json
import os
import select
import shutil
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
SPARE_BYTES = 500 * 10**6      # free disk space a full download must leave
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
SEED_FILE = os.path.join(STATE, 'seeding.json')
SEED = {'upload_kBps': 0, 'hours': 0, 'ratio': 0}      # 0 = no limit
metas = {}     # infohash -> what is remembered about a torrent besides libtorrent's resume data


def write_file(path, data):
    """Replaces a file in one step, so a killed engine never leaves half of one."""
    with open(path + '.tmp', 'wb') as f:
        f.write(data)
    os.replace(path + '.tmp', path)


def read_json(path):
    try:
        with open(path, encoding='utf-8') as f:
            value = json.load(f)
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def new_meta():
    # stopped: None, 'user', 'ratio' or 'time'.  forced: seed regardless of the limits.
    # full: the user asked for the whole torrent, not only what gets played.
    return {'files': [], 'seeded': 0.0, 'stopped': None, 'forced': False, 'full': False}


def save_meta(ih):
    write_file(os.path.join(STATE, ih + '.json'), json.dumps(metas[ih]).encode())


def set_seeding(values):
    changed = {}
    for k in SEED:
        if k in values:
            v = float(values[k])
            if not 0 <= v <= 1e6:           # also refuses NaN
                raise ValueError(f'{k} out of range')
            changed[k] = v
    SEED.update(changed)
    ses.apply_settings({'upload_rate_limit': int(SEED['upload_kBps'] * 1000)})


def ratio_of(s):
    """Uploaded / downloaded. A partial download counts what was actually fetched."""
    base = max(s.all_time_download, s.total_done)
    return s.all_time_upload / base if base else 0.0


def limit_reached(meta, s):
    if SEED['ratio'] and ratio_of(s) >= SEED['ratio']:
        return 'ratio'
    if SEED['hours'] and meta['seeded'] >= SEED['hours'] * 3600:
        return 'time'
    return None


def stop_torrent(ih, reason):            # call with tors_lock held
    handles[ih].pause()
    metas[ih].update(stopped=reason, forced=False)
    save_meta(ih)
    handles[ih].save_resume_data(lt.torrent_handle.save_info_dict)
    log('stopped seeding', ih, f'({reason})')


def start_torrent(ih, forced):           # call with tors_lock held
    handles[ih].resume()
    metas[ih].update(stopped=None, forced=forced)
    save_meta(ih)
    log('seeding', ih)


def police(elapsed):
    """Counts seeding time and applies the limits. Nothing is stopped while someone is watching it, or while a
    full copy the user asked for is still downloading."""
    with tors_lock:
        for ih, h in handles.items():
            meta, s = metas[ih], h.status()
            fetching = meta['full'] and not s.is_seeding
            if not meta['stopped'] and not fetching:
                meta['seeded'] += elapsed
            watched = any(t.readers for k, t in tors.items() if k.startswith(ih + ':'))
            if watched or fetching or meta['forced'] or meta['stopped'] == 'user':
                continue
            reason = limit_reached(meta, s)
            if reason and not meta['stopped']:
                stop_torrent(ih, reason)
            elif meta['stopped'] and not reason:   # the limit was raised or removed
                start_torrent(ih, False)


def download_full(ih):                   # call with tors_lock held
    """Fetches every file of the torrent. Returns what is wrong, or None once it is under way."""
    h = handles[ih]
    ti = h.torrent_file()
    need = ti.total_size() - h.status().total_done
    free = shutil.disk_usage(DL).free
    if need > free - SPARE_BYTES:
        return f'Not enough disk space: it needs {need / 1e9:.1f} GB and {free / 1e9:.1f} GB is free.'
    everything = [4] * ti.num_files()
    h.prioritize_files(everything)
    for _ in range(100):                 # applied in the background, see want_file
        if h.get_file_priorities() == everything:
            break
        time.sleep(0.05)
    h.prioritize_pieces([4] * ti.num_pieces())
    metas[ih]['full'] = True
    start_torrent(ih, metas[ih]['forced'])
    h.save_resume_data(lt.torrent_handle.save_info_dict)
    h.force_reannounce()                 # it may have no peers left to fetch from
    log('downloading the full copy', ih, f'{need / 1e9:.2f} GB to go')
    return None


def cancel_full(ih):                     # call with tors_lock held
    """Stops fetching the rest. What has arrived stays, and keeps seeding."""
    h = handles[ih]
    metas[ih]['full'] = False
    h.prioritize_pieces([0] * h.torrent_file().num_pieces())
    for key, t in tors.items():
        if key.startswith(ih + ':'):
            with t.lock:
                if t.readers:
                    t._apply()           # a player that is watching still gets its pieces
    save_meta(ih)
    h.save_resume_data(lt.torrent_handle.save_info_dict)


def delete_torrent(ih):
    """Removes a torrent together with its downloaded data. False if there is no such torrent."""
    with tors_lock:
        h = handles.pop(ih, None)
        if not h:
            return False
        for k in [k for k in tors if k.startswith(ih + ':')]:
            tors.pop(k).gone = True
        metas.pop(ih, None)
        ses.remove_torrent(h, lt.session.delete_files)
        for ext in ('.resume', '.json'):
            try: os.remove(os.path.join(STATE, ih + ext))
            except OSError: pass
    log('deleted', ih)
    return True


def load_saved():
    """Brings back every torrent from earlier runs, so that they seed again. Nothing is downloaded."""
    for name in os.listdir(STATE):
        if not name.endswith('.resume'):
            continue
        try:
            with open(os.path.join(STATE, name), 'rb') as f:
                p = lt.read_resume_data(f.read())
            ti = p.ti
            ih = str(ti.info_hashes().v1)
            meta = {**new_meta(), **read_json(os.path.join(STATE, ih + '.json'))}
            meta['files'] = meta['files'] or [i for i, prio in enumerate(p.file_priorities) if prio]
            p.save_path = DL
            p.flags &= ~lt.torrent_flags.auto_managed
            if meta['stopped']:
                p.flags |= lt.torrent_flags.paused
            else:
                p.flags &= ~lt.torrent_flags.paused
            # upload only, until a player asks; a full copy that was asked for carries on
            p.piece_priorities = [4 if meta['full'] else 0] * ti.num_pieces()
            h = ses.add_torrent(p)
            with tors_lock:
                handles[ih] = h
                metas[ih] = meta
                for idx in meta['files']:
                    tors[f'{ih}:{idx}'] = Tor(h, ti, idx)
            log('loaded', ih, ti.name(), f'stopped ({meta["stopped"]})' if meta['stopped'] else 'seeding')
        except Exception as e:  # noqa: BLE001
            log('could not load', name, e)


def episode_count(ti):
    """How many videos of a similar size the torrent holds: more than one means a pack, not a film with extras."""
    fs = ti.files()
    sizes = [fs.file_size(i) for i in range(ti.num_files()) if fs.file_path(i).rsplit('.', 1)[-1].lower() in MIME]
    return sum(1 for x in sizes if x >= max(sizes) * 0.3) if sizes else 0


def status_of(ih, h, meta, files):
    s = h.status()
    ti = h.torrent_file()
    progress = h.file_progress()
    done = sum(progress[t.idx] for t in files)       # played files only: a season pack is one torrent
    size = sum(t.size for t in files)
    total = ti.total_size()
    episodes = episode_count(ti)
    name = os.path.basename(files[0].path) if len(files) == 1 else s.name
    return {'name': name, 'torrent': s.name, 'episodes': episodes, 'played': len(files),
            'state': str(s.state), 'progress': round(done / size, 4) if size else 0,
            'down_kBps': s.download_rate // 1000, 'up_kBps': s.upload_rate // 1000,
            'peers': s.num_peers, 'seeds': s.num_seeds, 'readers': sum(len(t.readers) for t in files),
            'downloaded_mb': round(done / 1e6), 'file_mb': round(size / 1e6),
            'have_mb': round(s.total_done / 1e6), 'total_mb': round(total / 1e6),
            'complete': s.is_seeding, 'full': meta['full'],
            'free_mb': round(shutil.disk_usage(DL).free / 1e6),
            'uploaded_mb': round(s.all_time_upload / 1e6, 1), 'ratio': round(ratio_of(s), 3),
            'seeded_s': int(meta['seeded']), 'added': s.added_time,
            'stopped': meta['stopped'], 'forced': meta['forced']}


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
    saved = ticked = time.time()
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
                    ih = str(a.handle.info_hashes().v1)
                    with tors_lock:
                        if ih in handles:
                            write_file(os.path.join(STATE, ih + '.resume'), lt.write_resume_data_buf(a.params))
                except Exception as e:  # noqa: BLE001
                    log('resume save failed', e)
        try:
            if time.time() - ticked >= 1:
                now = time.time()
                police(now - ticked)
                ticked = now
            if time.time() - saved >= 20:
                saved = time.time()
                with tors_lock:
                    for ih, h in handles.items():
                        h.save_resume_data(lt.torrent_handle.save_info_dict)
                        save_meta(ih)
        except Exception as e:  # noqa: BLE001
            log('upkeep failed', e)


class Tor:
    def __init__(self, h, ti, idx):
        self.h, self.ti, self.idx = h, ti, idx
        self.ih = str(ti.info_hashes().v1)
        fs = ti.files()
        self.off = fs.file_offset(idx)
        self.size = fs.file_size(idx)
        self.path = os.path.join(DL, fs.file_path(idx))
        self.plen = ti.piece_length()
        self.first = self.off // self.plen
        self.last = (self.off + self.size - 1) // self.plen
        self.readers = {}      # connection id -> what that request is doing
        self.idle_timer = None
        self.gone = False      # deleted while a player may still be connected
        self.lock = threading.Lock()

    def _full(self):
        return metas.get(self.ih, {}).get('full', False)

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
            if self._full():
                keep.update(range(self.first, self.last + 1))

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
            with tors_lock:
                if self.ih in metas and metas[self.ih]['stopped']:
                    start_torrent(self.ih, False)  # playing it again puts it back to seeding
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
        """Nobody is watching: stop downloading, unless a full copy was asked for. Data fetched stays on disk."""
        with self.lock:
            if not self.readers and not self.gone:
                self.h.clear_piece_deadlines()
                rest = 4 if self._full() else 0
                self.h.prioritize_pieces([(pc, rest) for pc in range(self.first, self.last + 1)])
                self.h.save_resume_data(lt.torrent_handle.save_info_dict)   # keep what was just fetched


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
            p = lt.add_torrent_params()
            p.ti = ti
            p.save_path = DL
            p.flags &= ~lt.torrent_flags.auto_managed   # we decide what runs
            p.flags &= ~lt.torrent_flags.paused
            h = ses.add_torrent(p)
            h.prioritize_files([0] * ti.num_files())     # nothing but the video file being played
            want_file(h, idx, [0] * ti.num_pieces())     # nothing is fetched until a player asks
            handles[ih] = h
            metas[ih] = new_meta()
            t = Tor(h, ti, idx)
            tors[key] = t
            log('added', ih, ti.name(), f'file {idx}', f'{t.size / 1e9:.2f} GB', f'piece {t.plen}')
        if idx not in metas[ih]['files']:
            metas[ih]['files'].append(idx)
            save_meta(ih)
            t.h.save_resume_data(lt.torrent_handle.save_info_dict)    # remembered even if killed right away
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
        if self.headers.get('origin'):      # only the addon talks to the engine, never a web page
            return self.send_json({'error': 'forbidden'}, 403)
        if u.path in ('/full', '/partial'):
            ih = q.get('hash', [''])[0]
            with tors_lock:
                if ih not in handles:
                    return self.send_json({'error': 'unknown'}, 404)
                problem = download_full(ih) if u.path == '/full' else cancel_full(ih)
            return self.send_json({'error': problem} if problem else {'ok': ih}, 409 if problem else 200)
        if u.path in ('/stop', '/start', '/remove'):
            ih = q.get('hash', [''])[0]
            if u.path == '/remove':
                found = delete_torrent(ih)
            else:
                with tors_lock:
                    found = ih in handles
                    if found and u.path == '/stop':
                        stop_torrent(ih, 'user')
                    elif found:
                        start_torrent(ih, True)     # asked for by hand: the limits do not apply
            return self.send_json({'ok': ih} if found else {'error': 'unknown'}, 200 if found else 404)
        if u.path == '/settings':
            try:
                set_seeding(json.loads(raw or b'{}'))
            except (ValueError, TypeError) as e:
                return self.send_json({'error': str(e)}, 400)
            write_file(SEED_FILE, json.dumps(SEED).encode())
            return self.send_json(SEED)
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
            with tors_lock:
                out = {ih: status_of(ih, h, metas[ih], [t for k, t in tors.items() if k.startswith(ih + ':')])
                       for ih, h in handles.items()}
            return self.send_json(out)
        if u.path == '/settings':
            return self.send_json(SEED)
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
            while pos <= end and not t.gone:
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
        except RuntimeError:
            if not t.gone:        # a torrent deleted mid-read makes libtorrent raise
                raise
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
    log(f'libtorrent {lt.__version__} | local port {PORT} | peers on :{LISTEN} | data {DL}')
    server = Server(('127.0.0.1', PORT), Handler)
    try:
        set_seeding(read_json(SEED_FILE))
    except (ValueError, TypeError) as e:
        log('ignoring bad seeding settings:', e)
    load_saved()
    threading.Thread(target=pump_alerts, daemon=True).start()
    server.serve_forever()
