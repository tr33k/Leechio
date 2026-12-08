'use strict';
// Builds the list of streams Stremio shows for a movie or an episode.
//
// Movies:   TorrentLeech's own IMDb index (exact), plus name searches for releases nobody tagged.
// Episodes: single-episode releases and season packs / boxsets; the .torrent of each candidate is
//           opened to confirm it really contains the episode.
// Anime:    Kitsu ids, looked up by TorrentLeech's AniList tag and by name (see anime.js).
// Play links point back at this addon and never contain the tracker passkey.
const tl = require('./torrentleech');
const { lookupTitle } = require('./metadata');
const { lookupAnime, sameShow, coversAnimeEpisode, pickAnimeFile } = require('./anime');
const { pickVideo, pickEpisode } = require('./files');
const { matchesMovie, coversEpisode, isSingleEpisode, resolution, qualityFlags } = require('./release');
const { maxResults, movieCategories } = require('./settings');
const { log } = require('./log');

/** Torrents fetched up front, to show their piece size. The rest are fetched when played. */
const FETCH_TOP = 12;
/** Episode candidates opened to check their file list. Each one is a .torrent download. */
const MAX_EPISODE_CANDIDATES = 40;
/** Piece size assumed until a torrent has been fetched. */
const ASSUMED_PIECE_MIB = 4;

const formatSize = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(0)} MB`);
const bySeeders = (a, b) => b.seeders - a.seeders;
const logCount = (imdb, count, what) => log('streams', `${imdb}: ${count} ${what}`);

async function findMovieReleases(cfg, title, imdb) {
  const categories = movieCategories(cfg);
  const found = new Map();

  for (const r of (await tl.searchImdb(cfg, imdb, categories).catch(() => null)) || []) found.set(r.fid, r);

  const queries = [`${title.name} ${title.year || ''}`.trim(), title.name];
  const byName = (await Promise.all(queries.map((q) => tl.search(cfg, q).catch(() => [])))).flat();
  for (const r of byName) if (!found.has(r.fid) && matchesMovie(r.name, title)) found.set(r.fid, r);

  // TorrentLeech's IMDb endpoint does not reliably honour the category list, so enforce it here.
  for (const [fid, r] of found) if (r.cat && !categories.includes(r.cat)) found.delete(fid);

  logCount(imdb, found.size, `releases (categories ${categories.join(',')})`);
  return [...found.values()].sort(bySeeders).slice(0, maxResults(cfg));
}

async function findEpisodeReleases(cfg, title, imdb) {
  const season = String(title.season).padStart(2, '0');
  const lists = await Promise.all([
    tl.searchImdb(cfg, imdb, [], 4).catch(() => []),
    tl.search(cfg, `${title.name} ${title.tag}`).catch(() => []),
    tl.search(cfg, `${title.name} S${season}`).catch(() => []),
  ]);

  const found = new Map();
  for (const r of lists.flat()) {
    if (!coversEpisode(r.name, title)) continue;
    if (r.cat === tl.FOREIGN_TV && cfg.foreignTv === false) continue;
    found.set(r.fid, r);
  }
  logCount(imdb, found.size, `candidate releases for ${title.tag}`);

  const candidates = [...found.values()].sort(bySeeders).slice(0, MAX_EPISODE_CANDIDATES);
  const checked = await Promise.all(candidates.map(async (r) => {
    const torrent = await tl.getTorrent(cfg, r).catch(() => null);
    const file = torrent && pickEpisode(torrent, title.season, title.episode);
    return file ? { ...r, torrent, file } : null;
  }));
  const verified = checked.filter(Boolean).slice(0, maxResults(cfg));
  logCount(imdb, verified.length, 'releases contain the episode');
  return verified;
}

async function findAnimeReleases(cfg, anime) {
  const queries = anime.names.slice(0, 3);
  if (!anime.movie) {
    const pad = (n) => String(n).padStart(2, '0');
    queries.push(`${anime.names[0]} S${pad(anime.season)}E${pad(anime.inSeason)}`, `${anime.names[0]} ${pad(anime.absolute || anime.episode)}`);
  }
  const [tagged, ...named] = await Promise.all([
    anime.anilist ? tl.searchAnime(cfg, anime.anilist).catch(() => []) : [],
    ...queries.map((q) => tl.search(cfg, q).catch(() => [])),
  ]);

  const found = new Map();
  for (const r of tagged || []) found.set(r.fid, r);
  for (const r of named.flat()) if (r.cat === tl.ANIME && sameShow(r.name, anime.names)) found.set(r.fid, r);

  if (anime.movie) {
    logCount(anime.names[0], found.size, 'anime releases');
    return [...found.values()].sort(bySeeders).slice(0, maxResults(cfg));
  }

  const candidates = [...found.values()].filter((r) => coversAnimeEpisode(r.name, anime))
    .sort(bySeeders).slice(0, MAX_EPISODE_CANDIDATES);
  const checked = await Promise.all(candidates.map(async (r) => {
    const torrent = await tl.getTorrent(cfg, r).catch(() => null);
    const file = torrent && pickAnimeFile(torrent, anime);
    return file ? { ...r, torrent, file, pack: torrent.files.length > 1 } : null;
  }));
  const verified = checked.filter(Boolean).slice(0, maxResults(cfg));
  logCount(anime.names[0], verified.length, `releases contain episode ${anime.episode}`);
  return verified;
}

async function toStream(release, title, { base, token, cfg }) {
  const torrent = release.torrent || (await fetchIfTop(cfg, release));
  const pieceMiB = torrent ? torrent.pieceLength / 1048576 : ASSUMED_PIECE_MIB;
  const file = release.file
    ? release.file.path.split('/').pop()
    : torrent ? pickVideo(torrent).path.split('/').pop() : `${release.name}.mkv`;
  const isPack = release.pack ?? (release.file && !isSingleEpisode(release.name, title.season, title.episode));
  const category = tl.CATEGORIES[release.cat];

  const details = [
    category && `🏷 ${category}`,
    `👤 ${release.seeders}`,
    `💾 ${formatSize(release.size)}`,
    torrent && `🧩 ${pieceMiB.toFixed(pieceMiB < 1 ? 2 : 0)} MiB`,
    qualityFlags(release.name),
    release.freeleech && '🆓',
  ].filter(Boolean).join('  ');

  // Anime numbering cannot be rebuilt from a season and episode, so its link names the file itself.
  const query = title.anime ? (release.file ? `?f=${release.file.idx}` : '') : title.season ? `?s=${title.season}&e=${title.episode}` : '';
  return {
    name: `Leechio ${resolution(release.name)}`,
    title: [release.name, isPack && `📦 ${file}`, details].filter(Boolean).join('\n'),
    url: `${base}/${token}/play/${release.fid}/${encodeURIComponent(file)}${query}`,
    behaviorHints: { notWebReady: true, bingeGroup: `tl-${resolution(release.name)}`, filename: file },
    seeders: release.seeders,
  };
}

// Only the best-seeded releases get their .torrent downloaded just to show a piece size.
const fetchIfTop = (cfg, release) => (release.rank < FETCH_TOP ? tl.getTorrent(cfg, release).catch(() => null) : null);

/** @returns the `streams` array of a Stremio stream response */
async function buildStreams({ cfg, type, id, base, token }) {
  const isAnime = id.startsWith('kitsu:');
  const title = isAnime ? { ...(await lookupAnime(type, id)), anime: true } : await lookupTitle(type, id);
  const imdb = id.split(':')[0];

  const releases = isAnime ? await findAnimeReleases(cfg, title)
    : type === 'movie' ? await findMovieReleases(cfg, title, imdb) : await findEpisodeReleases(cfg, title, imdb);
  releases.forEach((r, i) => (r.rank = i));

  const streams = await Promise.all(releases.map((r) => toStream(r, title, { base, token, cfg })));
  return streams.sort(bySeeders).map(({ seeders, ...stream }) => stream);
}

module.exports = { buildStreams };
