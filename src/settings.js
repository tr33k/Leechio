'use strict';
// What a user can configure, and how the settings object is built, updated and shown to the settings page.
//
// Stored shape (all optional except the login and RSS key):
//   u, p            username and password          tluid, tlpass   browser cookies (works with 2FA)
//   rss             RSS key, used to download .torrent files
//   max             streams listed per title       movieCats       movie category ids to search
//   foreignMovies   include the Foreign section when opening a movie (default true)
//   foreignTv       include Foreign series when opening an episode  (default true)
const { CATEGORIES, FOREIGN_MOVIES, FOREIGN_TV, ANIME } = require('./torrentleech');

/** Everything except cam and telesync, which are unwatchable. */
const DEFAULT_MOVIE_CATEGORIES = [11, 37, 43, 14, 12, 13, 47, 15, 29];
const DEFAULT_MAX_RESULTS = 100;

/** Keeps only real movie categories. Foreign has its own switches, and Anime is always searched. */
const movieCategoryIds = (list) =>
  list.map(Number).filter((n) => CATEGORIES[n] && n !== FOREIGN_MOVIES && n !== FOREIGN_TV && n !== ANIME);

/** Older installs saved 8 as a default rather than a choice, so anything that low means "unset". */
const maxResults = (cfg) => (Number(cfg.max) > 8 ? Number(cfg.max) : DEFAULT_MAX_RESULTS);

/** The category ids to search when opening a movie. */
function movieCategories(cfg) {
  const chosen = cfg.movieCats && cfg.movieCats.length ? cfg.movieCats : DEFAULT_MOVIE_CATEGORIES;
  const ids = movieCategoryIds(chosen);
  ids.push(ANIME); // anime films are filed here and nowhere else
  if (cfg.foreignMovies !== false) ids.push(FOREIGN_MOVIES);
  return ids;
}

/** Settings for a brand new install, from the body of the setup page's save request. */
function createSettings(body) {
  const hasLogin = (body.tluid && body.tlpass) || (body.u && body.p);
  if (!body.rss || !hasLogin) return null;
  return {
    u: body.u, p: body.p, tluid: body.tluid, tlpass: body.tlpass,
    rss: body.rss,
    max: Number(body.max) || DEFAULT_MAX_RESULTS,
    movieCats: Array.isArray(body.movieCats) ? movieCategoryIds(body.movieCats) : undefined,
    foreignMovies: body.foreignMovies !== false,
    foreignTv: body.foreignTv !== false,
  };
}

/** Applies a settings-page change to saved settings. A blank credential field keeps what is saved. */
function updateSettings(saved, body) {
  const next = { ...saved };
  for (const key of ['u', 'p', 'tluid', 'tlpass', 'rss']) if (body[key]) next[key] = body[key];
  if (Array.isArray(body.movieCats)) next.movieCats = movieCategoryIds(body.movieCats);
  if (typeof body.foreignMovies === 'boolean') next.foreignMovies = body.foreignMovies;
  if (typeof body.foreignTv === 'boolean') next.foreignTv = body.foreignTv;
  if (body.max) next.max = Number(body.max);
  if (body.deleteLogin === 'password') { delete next.u; delete next.p; }
  if (body.deleteLogin === 'cookies') { delete next.tluid; delete next.tlpass; }
  return next;
}

/** The non-secret part of the settings, for the settings page. */
function publicView(cfg) {
  return {
    movieCats: movieCategoryIds(cfg.movieCats || DEFAULT_MOVIE_CATEGORIES),
    foreignMovies: cfg.foreignMovies !== false,
    foreignTv: cfg.foreignTv !== false,
    max: maxResults(cfg),
    mode: cfg.tluid ? 'cookies' : 'password',
    hasPassword: !!(cfg.u && cfg.p),
    hasCookies: !!(cfg.tluid && cfg.tlpass),
  };
}

module.exports = {
  DEFAULT_MOVIE_CATEGORIES, movieCategoryIds, maxResults, movieCategories,
  createSettings, updateSettings, publicView,
};
