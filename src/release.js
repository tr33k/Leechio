'use strict';
// Reading release names: does a name match a movie or an episode, and what quality is it.

/** Lower-case, punctuation-free form used for comparing titles. */
const normalise = (s) => s.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Does a release name look like this movie? The title must appear in the name, and any year in the
 * name must be the movie's year (give or take one) so that remakes are rejected.
 * `title` is { name, year }.
 */
function matchesMovie(releaseName, title) {
  if (!normalise(releaseName).includes(normalise(title.name))) return false;
  if (title.year) {
    const years = [...releaseName.matchAll(/\b(19\d\d|20\d\d)\b/g)]
      .map((m) => +m[1])
      .filter((y) => y !== 1080 && y !== 2160); // resolutions that look like years
    if (years.length && !years.some((y) => Math.abs(y - title.year) <= 1)) return false;
  }
  return true;
}

/**
 * Could a release name cover season `title.season`, episode `title.episode`? Accepts single
 * episodes ("S01E02", "S01E01-E03"), season ranges ("S01-S05"), single seasons ("S01") and
 * unlabelled "Complete" packs. This is only a cheap pre-filter: the torrent's file list decides.
 */
function coversEpisode(releaseName, title) {
  if (!normalise(releaseName).includes(normalise(title.name))) return false;

  const episodes = [...releaseName.matchAll(/\bS(\d{1,2})[ ._-]?E(\d{1,3})(?:[ ._-]?E?(\d{1,3}))?/gi)];
  if (episodes.length) {
    return episodes.some((m) => +m[1] === title.season && title.episode >= +m[2] && title.episode <= +(m[3] || m[2]));
  }
  const ranges = [...releaseName.matchAll(/\bS(?:eason)?s?[ ._]?(\d{1,2})[ ._]?(?:-|to|&)[ ._]?S?(?:eason)?[ ._]?(\d{1,2})\b/gi)];
  if (ranges.length) return ranges.some((m) => title.season >= +m[1] && title.season <= +m[2]);

  const seasons = [...releaseName.matchAll(/\bS(?:eason)?[ ._]?(\d{1,2})\b/gi)].map((m) => +m[1]);
  if (seasons.length) return seasons.includes(title.season);

  return /complete|collection|boxset|all seasons/i.test(releaseName);
}

/** True if the name carries this exact episode tag (as opposed to being a pack that contains it). */
const isSingleEpisode = (releaseName, season, episode) =>
  new RegExp(`s0*${season}[ ._-]?e0*${episode}(?!\\d)`, 'i').test(releaseName);

/** "2160p", "1080p", ... or "SD" when the name has no resolution. */
function resolution(releaseName) {
  const m = releaseName.match(/\b(2160p|4k|1080p|720p|480p)\b/i);
  return m ? m[1].toLowerCase().replace('4k', '2160p') : 'SD';
}

/** Short quality tags worth showing next to a stream ("HDR HEVC WEB"). */
function qualityFlags(releaseName) {
  return [
    /hdr|dv|dolby.?vision/i.test(releaseName) && 'HDR',
    /x265|hevc/i.test(releaseName) && 'HEVC',
    /remux/i.test(releaseName) && 'REMUX',
    /web-?dl|webrip/i.test(releaseName) && 'WEB',
    /blu-?ray|bdrip/i.test(releaseName) && 'BluRay',
  ].filter(Boolean).join(' ');
}

module.exports = { normalise, matchesMovie, coversEpisode, isSingleEpisode, resolution, qualityFlags };
