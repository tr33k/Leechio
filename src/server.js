'use strict';
// HTTP routes.
//
//   /configure, /save, /check          first-time setup page and its API          (this PC only)
//   /status, /engine-status            what is downloading and seeding             (this PC only)
//   /seeding, /torrent                 seeding limits; stop, resume or delete      (this PC only)
//   /autostart                         start-with-computer switch                  (this PC only)
//   /<token>/manifest.json             the Stremio addon manifest
//   /<token>/stream/<type>/<id>.json   streams for a movie or episode
//   /<token>/play/<fid>/<name>         the video, as a seekable HTTP stream
//   /<token>/configure, /settings      settings page of an installed addon
//   /update/<token>                    save changes from that page
const http = require('http');
const fs = require('fs');
const path = require('path');
const pkg = require('../package.json');
const { WEB_DIR } = require('./config');
const { readBody, sendJson, sendHtml, sendText, isLocalRequest, isLoopbackHost, isOwnPage, stripV4Prefix } = require('./http');
const { buildStreams } = require('./streams');
const { pickVideo, pickEpisode } = require('./files');
const { createSettings, updateSettings, publicView } = require('./settings');
const tl = require('./torrentleech');
const engine = require('./engine/client');
const autostart = require('./autostart');
const { log } = require('./log');

/** What Stremio may ask streams for. These ids end up inside tracker and metadata URLs. */
const STREAM_TYPES = new Set(['movie', 'series', 'anime']);
const STREAM_ID = /^(tt\d+(:\d+:\d+)?|kitsu:\d+(:\d+)?)$/;

/** Pages of the addon itself. A token in the path means a Stremio install; these have none. */
const LOCAL_ONLY = new Set(['/save', '/check', '/status', '/engine-status', '/configure', '/autostart', '/seeding', '/torrent']);

const manifest = (configured) => ({
  id: 'community.torrentleech.private',
  version: pkg.version,
  name: 'Leechio',
  description: 'TorrentLeech addon for Stremio',
  resources: ['stream'],
  types: ['movie', 'series', 'anime'],
  idPrefixes: ['tt', 'kitsu'],
  catalogs: [],
  behaviorHints: { configurable: true, configurationRequired: !configured },
});

function createServer({ store }) {
  const page = (name) => fs.readFileSync(path.join(WEB_DIR, name), 'utf8');
  const pages = { configure: page('configure.html'), status: page('status.html') };

  /** Passes on what the engine answered. */
  const sendEngine = (res, reply) => (reply ? sendJson(res, reply.body, reply.status) : sendJson(res, {}, 502));

  async function seedingRoutes(req, res, url) {
    if (url === '/seeding' && req.method === 'GET') return sendEngine(res, await engine.seeding());
    if (req.method !== 'POST' || !isOwnPage(req)) return sendJson(res, { error: 'forbidden' }, 403);
    const body = JSON.parse(await readBody(req));
    if (url === '/seeding') return sendEngine(res, await engine.seeding(body));
    if (!engine.isAction(body.action) || !/^[0-9a-f]{40}$/.test(body.hash)) return sendJson(res, { error: 'bad request' }, 400);
    return sendEngine(res, await engine.control(body.action, body.hash));
  }

  async function setupRoutes(req, res, url) {
    if (url === '/seeding' || url === '/torrent') return seedingRoutes(req, res, url);
    if (url === '/save' && req.method === 'POST') {
      const settings = createSettings(JSON.parse(await readBody(req)));
      if (!settings) return sendJson(res, { error: 'missing fields' }, 400);
      return sendJson(res, { token: store.create(settings) });
    }
    if (url === '/check' && req.method === 'POST') { // tests a login without saving anything
      const c = JSON.parse(await readBody(req));
      try {
        const rows = await tl.search({ u: c.u, p: c.p, tluid: c.tluid, tlpass: c.tlpass }, 'the');
        return sendJson(res, { ok: true, count: rows.length });
      } catch (err) {
        return sendJson(res, { ok: false, error: err.message });
      }
    }
    if (url === '/status') return sendHtml(res, pages.status);
    if (url === '/engine-status') {
      const status = await engine.status();
      return status ? sendJson(res, status) : sendJson(res, {}, 502);
    }
    if (url === '/autostart') {
      if (req.method === 'POST') {
        try { autostart.set(JSON.parse(await readBody(req)).enabled === true); }
        catch (err) { return sendJson(res, { error: err.message }, 400); }
      }
      return sendJson(res, { supported: autostart.supported(), enabled: autostart.enabled(), platform: autostart.platform });
    }
    // "/" and "/configure": once something is saved, open that instead of an empty setup form.
    const token = isLocalRequest(req) && isLoopbackHost(req) && store.latest();
    if (token) {
      res.writeHead(302, { location: `/${token}/configure`, 'cache-control': 'no-store' });
      return res.end();
    }
    return sendHtml(res, pages.configure);
  }

  async function play(req, res, token, fid) {
    if (!engine.state.ok) {
      return sendText(res, 503, 'The streaming engine is not set up. Run "npm run setup" in the addon folder, then restart.');
    }
    const cfg = store.get(token); // also validates the token
    if (!/^\d+$/.test(fid)) return sendText(res, 404, 'No such release.');
    let torrent = tl.cachedTorrent(fid);
    if (!torrent) {
      // After a restart the release list is empty. The download URL only needs the id; the file name is cosmetic.
      const release = tl.cachedRelease(fid) || { fid, filename: `${fid}.torrent` };
      torrent = await tl.getTorrent(cfg, release);
    }
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    const file = (q.get('f') && torrent.files.find((f) => f.idx === +q.get('f')))
      || (q.get('s') && pickEpisode(torrent, +q.get('s'), +q.get('e'))) || pickVideo(torrent);
    return engine.proxyPlay(req, res, torrent, file);
  }

  async function tokenRoutes(req, res, parts) {
    const [token, section, ...rest] = parts;
    switch (section) {
      case 'manifest.json': return sendJson(res, manifest(true));
      case 'configure': return sendHtml(res, pages.configure);
      case 'settings': return sendJson(res, publicView(store.get(token)));
      case 'stream': {
        const [type, file = ''] = rest;
        const id = file.replace(/\.json$/, '');
        if (!STREAM_TYPES.has(type) || !STREAM_ID.test(id)) return sendJson(res, { streams: [] });
        const streams = await buildStreams({ cfg: store.get(token), type, id, base: `http://${req.headers.host}`, token });
        return sendJson(res, { streams, cacheMaxAge: 60 });
      }
      case 'play': return play(req, res, token, rest[0]);
      default: return sendJson(res, { error: 'not found' }, 404);
    }
  }

  async function handle(req, res) {
    const url = decodeURIComponent(req.url.split('?')[0]);
    const parts = url.split('/').filter(Boolean);
    log('req', `from ${stripV4Prefix(req.socket.remoteAddress)} ${req.method} /${parts[0] && parts[0].length > 20 ? '<token>' : parts[0] || ''}/${parts.slice(1, 3).join('/')} range=${req.headers.range || '-'}`);

    // The addon may be reachable from other devices, but its own pages are for this machine only.
    if ((!parts.length || LOCAL_ONLY.has(url)) && !isLocalRequest(req)) {
      return sendText(res, 403, 'Open this page on the PC that runs the addon.');
    }
    if (!parts.length || LOCAL_ONLY.has(url)) return setupRoutes(req, res, url || '/');

    if (parts[0] === 'manifest.json') return sendJson(res, manifest(false));
    if (parts[0] === 'update' && parts[1] && req.method === 'POST') {
      store.set(parts[1], updateSettings(store.get(parts[1]), JSON.parse(await readBody(req))));
      return sendJson(res, { ok: true });
    }
    return tokenRoutes(req, res, parts);
  }

  return http.createServer(async (req, res) => {
    try {
      await handle(req, res);
    } catch (err) {
      log('http', err.message);
      if (res.headersSent) return res.destroy();
      sendJson(res, { streams: [] });
    }
  });
}

module.exports = { createServer, manifest };
