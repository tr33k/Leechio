'use strict';
// Anime opened from the Kitsu catalogue ("kitsu:<id>" or "kitsu:<id>:<episode>").
//
// TorrentLeech files anime under its own category and tags releases with an AniList id instead of an
// IMDb id. The tagging is loose (several seasons often share one id) and release groups number episodes
// in different ways, so an episode is known here by all of its numbers:
//   episode              within this Kitsu entry      "[Group] Show S2 - 09"
//   season, inSeason     the IMDb / TVDB numbering    "Show S02E09"
//   absolute             counted from the first one   "[Group] Show - 1179"
const { isVideo, pickVideo } = require('./files');
const { normalise } = require('./release');

const KITSU_ADDON = 'https://anime-kitsu.strem.fun/meta';
const KITSU_API = 'https://kitsu.io/api/edge';

const partNumber = (name) => +(name.match(/\b(?:part|cour)[ ._]?(\d)\b/i) || [])[1] || undefined;

const seasonNumbers = (name) =>
  [...name.matchAll(/\bS(?:eason)?[ ._]?(\d{1,2})\b|\b(\d)(?:nd|rd|th) Season\b/gi)].map((m) => +(m[1] || m[2]));

/** "Sousou no Frieren 2nd Season" -> "Sousou no Frieren": release names rarely spell the season the same way. */
const baseTitle = (name) =>
  name.replace(/[\s:-]*\b(the final season|final season|\d+(st|nd|rd|th) season|season \d+|part \d+|cour \d+|S\d+)\b.*$/i, '').trim();

/** Turns a Kitsu meta object into what the search and the file picker need. */
function describe(meta, episode) {
  const video = (meta.videos || []).find((v) => v.id.split(':')[2] === String(episode)) || {};
  const all = [meta.name, ...(meta.aliases || [])];
  const names = [...new Set(all.map(baseTitle).filter((n) => /[a-z]{2}/i.test(n)))];
  const named = all.flatMap(seasonNumbers)[0];
  return {
    names,
    year: parseInt(meta.year || meta.releaseInfo, 10) || undefined,
    movie: !episode || (meta.videos || []).length === 1,
    episode: episode ? +episode : undefined,
    season: video.imdbSeason || named || 1,
    inSeason: video.imdbEpisode || +episode || undefined,
    absolute: video.absoluteEpisode,
    part: all.map(partNumber).find(Boolean),
  };
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return res.json();
}

/** Looks a Kitsu id up. `anilist` is missing when Kitsu has no mapping, and the search then goes by name. */
async function lookupAnime(type, id) {
  const [, kitsu, episode] = id.split(':');
  const [{ meta }, mappings] = await Promise.all([
    getJson(`${KITSU_ADDON}/${type}/kitsu:${kitsu}.json`),
    getJson(`${KITSU_API}/anime/${kitsu}/mappings`).catch(() => ({ data: [] })),
  ]);
  const anilist = mappings.data.find((m) => m.attributes.externalSite === 'anilist/anime');
  return { ...describe(meta, episode), anilist: anilist && anilist.attributes.externalId };
}

/** For results of a name search: is this the show, and not a spin-off whose title merely starts the same way? */
function sameShow(releaseName, names) {
  const plain = normalise(releaseName.replace(/^\s*\[[^\]]*\]/, '').replace(/\([^)]*\)|\[[^\]]*\]/g, ' '));
  return names.some((name) => {
    const wanted = normalise(name);
    if (!wanted || !`${plain} `.startsWith(`${wanted} `)) return false;
    const rest = plain.slice(wanted.length).trim();
    return /^($|s\d|season|\d|part|cour|final|the final|complete|batch|bd|blu|web|dual|multi|repack|proper|uncut|tv)/.test(rest);
  });
}

/** "S04E17" or "S01E01-E03" tags in a name. */
const episodeTags = (name) =>
  [...name.matchAll(/\bS(\d{1,2})[ ._-]?E(\d{1,4})(?:[ ._]?-[ ._]?E?(\d{1,4}))?(?![a-z\d])/gi)]
    .map((m) => ({ season: +m[1], from: +m[2], to: +(m[3] || m[2]) }));

const tagMatches = (tags, want) => tags.some((t) => t.season === want.season && want.inSeason >= t.from && want.inSeason <= t.to);

/** The number in "Show - 09 (1080p)", the way fansub groups write it. */
const dashNumber = (name) =>
  +(name.match(/\s-\s(\d{1,4})(?:v\d)?(?=\s*(?:[[(]|$|\.[a-z0-9]{2,4}$))/i) || [])[1] || undefined;

/** Cheap check on a release name. The file list has the final say. */
function coversAnimeEpisode(releaseName, want) {
  const part = partNumber(releaseName);
  if (part && want.part && part !== want.part) return false;

  const tags = episodeTags(releaseName);
  if (tags.length) return tagMatches(tags, want);

  const range = releaseName.match(/\bS(\d{1,2})[ ._]?-[ ._]?S(\d{1,2})\b/i);
  if (range) return want.season >= +range[1] && want.season <= +range[2];

  const seasons = seasonNumbers(releaseName);
  const number = dashNumber(releaseName);
  if (number) return number === want.absolute || (number === want.episode && (!seasons.length || seasons.includes(want.season)));

  return !seasons.length || seasons.includes(want.season);
}

/** The file holding this episode (or the movie), or null if the torrent does not have it. */
function pickAnimeFile(torrent, want) {
  if (want.movie) return pickVideo(torrent);

  const videos = torrent.files.filter((f) => isVideo(f.path)
    && !/sample|\bNC ?(OP|ED)|\b(extras?|bonus|menus?|trailers?|previews?|specials?)\b/i.test(f.path));
  const largest = (files) => (files.length ? files.reduce((a, b) => (b.length > a.length ? b : a)) : null);
  const baseName = (f) => f.path.split('/').pop();

  // A pack that uses SxxEyy is trusted completely: guessing from bare numbers could cross seasons.
  if (videos.some((f) => episodeTags(baseName(f)).length)) {
    return largest(videos.filter((f) => tagMatches(episodeTags(baseName(f)), want)));
  }

  const numbered = videos.map((file) => {
    const name = baseName(file);
    const folders = file.path.split('/').slice(0, -1).flatMap(seasonNumbers);
    if (folders.length && !folders.includes(want.season)) return null;
    const other = name.match(/\b(?:E|EP|Episode)[ ._]?(\d{1,4})\b/i) || name.match(/^(\d{1,4})(?=[ ._-])/);
    return { file, number: dashNumber(name) || (other && +other[1]) };
  }).filter(Boolean);

  for (const number of [want.absolute, want.episode]) {
    const hits = numbered.filter((n) => number && n.number === number).map((n) => n.file);
    if (hits.length) return largest(hits);
  }
  return null;
}

module.exports = { lookupAnime, describe, sameShow, coversAnimeEpisode, pickAnimeFile };
