'use strict';
// Looks up the title behind a Stremio id. Stremio ids are IMDb ids ("tt1375666"), plus
// ":season:episode" for series.

const CINEMETA = 'https://v3-cinemeta.strem.io/meta';

/**
 * @returns movie:  { name, year }
 *          series: { name, season, episode, tag }  where tag is "S01E02"
 */
async function lookupTitle(type, id) {
  const [imdb, season, episode] = id.split(':');
  const res = await fetch(`${CINEMETA}/${type}/${imdb}.json`);
  if (!res.ok) throw new Error(`Cinemeta lookup failed for ${id}: ${res.status}`);
  const { meta } = await res.json();

  if (type === 'movie') return { name: meta.name, year: parseInt(meta.year, 10) || undefined };

  const pad = (n) => String(n).padStart(2, '0');
  return { name: meta.name, season: +season, episode: +episode, tag: `S${pad(season)}E${pad(episode)}` };
}

module.exports = { lookupTitle };
