'use strict';
// Bridge to the streaming engine (engine/engine.py), a small libtorrent HTTP server.
//
// The engine is the only process that ever sees a passkeyed tracker URL. This module starts it,
// hands it .torrent files, and proxies a player's (Range) requests to it.
const { spawn } = require('child_process');
const { Readable } = require('stream');
const path = require('path');
const { ROOT, ENGINE_PORT, ENGINE_URL } = require('../config');
const { enginePython } = require('./python');
const { log } = require('../log');

const URL_ = ENGINE_URL || `http://127.0.0.1:${ENGINE_PORT}`;
const RESPONSE_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges'];

/** `ok` turns false when no Python with libtorrent could be found at startup. */
const state = { ok: true };

// "<infohash>:<file index>" -> Promise. One entry per file played, because a season pack is one torrent
// with many playable files.
const added = new Map();

function start() {
  if (ENGINE_URL) return; // managed elsewhere
  const python = enginePython();
  if (!python) {
    state.ok = false;
    log('engine', 'Not set up. Run "npm run setup" once (needs Python 3.10-3.13), then start the addon again.');
    return;
  }
  const child = spawn(python, [path.join(ROOT, 'engine', 'engine.py')], {
    env: { ...process.env, ENGINE_PORT: String(ENGINE_PORT) },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  child.on('exit', (code) => log('engine', `exited (${code})`));
  process.on('exit', () => child.kill());
}

/** Makes sure the engine has this torrent and knows which file will be played. */
function ensure(torrent, fileIndex) {
  const key = `${torrent.infoHash}:${fileIndex}`;
  if (added.has(key)) return added.get(key);
  const pending = fetch(`${URL_}/add?idx=${fileIndex}`, { method: 'POST', body: torrent.raw })
    .then(async (res) => {
      if (!res.ok) throw new Error(`engine add failed: ${res.status} ${await res.text()}`);
    })
    .catch((err) => { added.delete(key); throw err; });
  added.set(key, pending);
  return pending;
}

/** Streams `file` of `torrent` to a player, honouring Range requests so seeking works. */
async function proxyPlay(req, res, torrent, file) {
  const abort = new AbortController();
  res.on('close', () => abort.abort()); // the player left or seeked: stop this stream
  await ensure(torrent, file.idx);
  if (abort.signal.aborted) return;

  const headers = req.headers.range ? { range: req.headers.range } : {};
  const open = () => fetch(`${URL_}/stream/${torrent.infoHash}/${file.idx}/video`, { method: req.method, headers, signal: abort.signal });

  let upstream = await open();
  if (upstream.status === 404) { // the engine restarted or dropped the torrent: add it again, once
    added.delete(`${torrent.infoHash}:${file.idx}`);
    await ensure(torrent, file.idx);
    upstream = await open();
  }

  const out = { 'access-control-allow-origin': '*' };
  for (const name of RESPONSE_HEADERS) if (upstream.headers.get(name)) out[name] = upstream.headers.get(name);
  res.writeHead(upstream.status, out);
  if (req.method === 'HEAD' || !upstream.body) return res.end();
  Readable.fromWeb(upstream.body).on('error', () => res.destroy()).pipe(res);
}

/** The engine's own status (what it is downloading), or null if it is not reachable. */
async function status() {
  const res = await fetch(`${URL_}/status`).catch(() => null);
  return res ? res.json() : null;
}

/** A request to the engine's control API: { status, body }, or null if it is not reachable. */
async function call(path, options) {
  const res = await fetch(`${URL_}${path}`, options).catch(() => null);
  return res ? { status: res.status, body: await res.json() } : null;
}

/** Reads the seeding limits, or saves `values` and returns them. */
const seeding = (values) => call('/settings', values && { method: 'POST', body: JSON.stringify(values) });

const ACTIONS = { stop: 'stop', resume: 'start', delete: 'remove', full: 'full', partial: 'partial' };

/** Stops, resumes or deletes one torrent, or starts and cancels the download of its full copy. */
function control(action, infoHash) {
  if (action === 'delete') {
    for (const key of added.keys()) if (key.startsWith(`${infoHash}:`)) added.delete(key);
  }
  return call(`/${ACTIONS[action]}?hash=${infoHash}`, { method: 'POST' });
}

const isAction = (action) => Object.hasOwn(ACTIONS, action);

module.exports = { start, proxyPlay, status, seeding, control, isAction, state };
