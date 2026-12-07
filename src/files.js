'use strict';
// Choosing which file inside a torrent to play.

const isVideo = (p) => /\.(mkv|mp4|avi|mov|m4v|ts|webm)$/i.test(p);
const baseName = (p) => p.split('/').pop();
const largest = (files) => files.reduce((a, b) => (b.length > a.length ? b : a));

/** The main video of a torrent: its largest video file, ignoring samples (falls back to the first file). */
function pickVideo(torrent) {
  const videos = torrent.files.filter((f) => isVideo(f.path));
  const real = videos.filter((f) => !/sample/i.test(f.path));
  const pool = real.length ? real : videos;
  return pool.length ? largest(pool) : torrent.files[0];
}

/**
 * The file for season `s`, episode `e` inside a season pack, or null if the pack does not have it.
 * Tries "S01E02", then "1x02", then a bare "E02" / "Episode 2" (for packs organised in season folders).
 */
function pickEpisode(torrent, s, e) {
  const videos = torrent.files.filter((f) => isVideo(f.path) && !/sample/i.test(f.path));
  const patterns = [
    new RegExp(`s0*${s}[ ._-]?e0*${e}(?!\\d)`, 'i'),
    new RegExp(`(?<!\\d)0*${s}x0*${e}(?!\\d)`, 'i'),
    new RegExp(`(?:^|[^a-z0-9])(?:e|ep|episode)[ ._-]?0*${e}(?!\\d)`, 'i'),
  ];
  for (const re of patterns) {
    const hits = videos.filter((f) => re.test(baseName(f.path)));
    if (hits.length) return largest(hits);
  }
  return null;
}

module.exports = { isVideo, pickVideo, pickEpisode };
