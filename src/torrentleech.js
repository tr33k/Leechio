'use strict';
// TorrentLeech client.
//
// TorrentLeech has no public API. This talks to the same JSON endpoints the website's own pages use,
// so they can change without notice. If searches start failing, this is the file to look at.
//
//   login       POST /user/account/login/                      -> tluid / tlpass cookies
//   search      GET  /torrents/browse/list/query/<text>/...     -> JSON list
//   by IMDb id  GET  /torrents/browse/list/imdbID/<id>/...      -> JSON list, 35 rows per page
//   by AniList  GET  /torrents/browse/list/animeID/<id>/...     -> the same, for anime
//   .torrent    GET  /rss/download/<fid>/<rss key>/<file name>
const { parseTorrent } = require('./torrent');
const { log } = require('./log');

const BASE = 'https://www.torrentleech.org';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) leechio/0.1';
const SESSION_TTL_MS = 6 * 3600e3;

/** Category id -> label. */
const CATEGORIES = {
  8: 'Cam', 9: 'TS/TC', 11: 'DVDRip/Screener', 12: 'DVD-R', 13: 'Bluray', 14: 'BlurayRip', 15: 'Boxsets',
  29: 'Documentaries', 34: 'Anime', 37: 'WEBRip', 43: 'HDRip', 47: '4K',
  36: 'Foreign', 44: 'Foreign TV',
};
const FOREIGN_MOVIES = 36;
const FOREIGN_TV = 44;
const ANIME = 34;

const sessions = new Map();     // username -> { cookie, at }
const torrentCache = new Map(); // fid -> parsed .torrent
const releaseCache = new Map(); // fid -> search row, so /play can still download the .torrent after a restart of the list

async function login(username, password) {
  const res = await fetch(`${BASE}/user/account/login/`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': USER_AGENT },
    body: new URLSearchParams({ username, password }),
  });
  const cookies = res.headers.getSetCookie().map((c) => c.split(';')[0]);

  // A failed login still answers 302 but sets the auth cookies to "deleted".
  const failed = !cookies.some((c) => /^(tluid|tlpass|tl_uid|tl_pass)=/.test(c)) || cookies.some((c) => /^(tlpass|tluid)=deleted/.test(c));
  if (failed) {
    log('tl', `login rejected (HTTP ${res.status})`);
    throw new Error('TorrentLeech login failed: wrong username or password, or 2FA is on (use the Cookies tab instead)');
  }
  const session = { cookie: cookies.join('; '), at: Date.now() };
  sessions.set(username, session);
  return session;
}

/** Cookie mode (works with 2FA) uses the browser's cookies directly; password mode logs in and caches the session. */
async function session(cfg, forceLogin) {
  if (cfg.tluid && cfg.tlpass) return { cookie: `tluid=${cfg.tluid}; tlpass=${cfg.tlpass}` };
  const cached = sessions.get(cfg.u);
  if (!forceLogin && cached && Date.now() - cached.at < SESSION_TTL_MS) return cached;
  return login(cfg.u, cfg.p);
}

function mapRows(data) {
  const rows = (data.torrentList || []).map((t) => ({
    fid: t.fid,
    name: t.name,
    filename: t.filename,
    size: t.size,
    cat: Number(t.categoryID),
    seeders: t.seeders,
    leechers: t.leechers,
    freeleech: t.download_multiplier === 0,
  }));
  for (const r of rows) releaseCache.set(String(r.fid), r);
  return rows;
}

/** GET a /torrents/browse/list/... path. Returns the rows, or null if the site did not answer with JSON. */
async function listPath(cfg, suffix, retry = true) {
  const s = await session(cfg, !retry);
  const res = await fetch(`${BASE}/torrents/browse/list/${suffix}`, { headers: { cookie: s.cookie, 'user-agent': USER_AGENT } });
  const type = res.headers.get('content-type') || '';
  if (type.includes('json')) return mapRows(await res.json());

  const body = (await res.text()).replace(/\s+/g, ' ');
  log('tl', `list answered ${res.status} ${type}, not JSON`);
  if (/<title>[^<]*login/i.test(body)) { // sent back to the login page: the session is no good
    if (cfg.tluid) throw new Error('TorrentLeech cookies rejected or expired: log in again in your browser and paste fresh cookies');
    if (retry) return listPath(cfg, suffix, false);
    throw new Error('TorrentLeech search failed');
  }
  return null;
}

async function search(cfg, query) {
  const rows = await listPath(cfg, `query/${encodeURIComponent(query)}/orderby/seeders/order/desc`);
  if (!rows) throw new Error('TorrentLeech search failed');
  return rows;
}

/**
 * Search by IMDb id (exact, no title guessing). `categories` limits the result, [] means all.
 * The site answers one page of about 35 rows at a time, so this walks the pages.
 */
function searchImdb(cfg, imdb, categories = [], maxPages = 6) {
  const cats = categories.length ? `/categories/${categories.join(',')}` : '';
  return searchPages(cfg, `imdbID/${encodeURIComponent(imdb)}${cats}`, maxPages);
}

/** Search by AniList id, which is how TorrentLeech tags anime. */
const searchAnime = (cfg, anilist, maxPages = 4) => searchPages(cfg, `animeID/${Number(anilist)}`, maxPages);

async function searchPages(cfg, path, maxPages) {
  const all = new Map();
  for (let page = 1; page <= maxPages; page++) {
    const rows = await listPath(cfg, `${path}/orderby/seeders/order/desc${page > 1 ? `/page/${page}` : ''}`);
    if (!rows) return page === 1 ? null : [...all.values()];
    const before = all.size;
    for (const r of rows) all.set(r.fid, r);
    if (rows.length === 0 || all.size === before) break; // empty page, or the site repeated page 1
  }
  return [...all.values()];
}

/** Downloads and parses the .torrent of a release (cached). The raw bytes are kept for the engine. */
async function getTorrent(cfg, release) {
  if (torrentCache.has(release.fid)) return torrentCache.get(release.fid);
  const res = await fetch(`${BASE}/rss/download/${encodeURIComponent(release.fid)}/${cfg.rss}/${encodeURIComponent(release.filename)}`, {
    headers: { 'user-agent': USER_AGENT },
  });
  if (!res.ok) throw new Error(`download ${release.fid}: ${res.status}`);
  const raw = Buffer.from(await res.arrayBuffer());
  const torrent = { ...parseTorrent(raw), raw };
  torrentCache.set(release.fid, torrent);
  return torrent;
}

const cachedTorrent = (fid) => torrentCache.get(Number(fid)) || torrentCache.get(fid);
const cachedRelease = (fid) => releaseCache.get(String(fid));

module.exports = {
  CATEGORIES, FOREIGN_MOVIES, FOREIGN_TV, ANIME,
  search, searchImdb, searchAnime, getTorrent, cachedTorrent, cachedRelease,
};
