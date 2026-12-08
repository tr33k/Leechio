'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_MOVIE_CATEGORIES, movieCategoryIds, maxResults, movieCategories,
  createSettings, updateSettings, publicView,
} = require('../src/settings');

test('createSettings needs an RSS key and one kind of login', () => {
  assert.equal(createSettings({ u: 'a', p: 'b' }), null, 'no RSS key');
  assert.equal(createSettings({ rss: 'k' }), null, 'no login');
  assert.equal(createSettings({ rss: 'k', u: 'a' }), null, 'half a login');
  assert.ok(createSettings({ rss: 'k', u: 'a', p: 'b' }));
  assert.ok(createSettings({ rss: 'k', tluid: '1', tlpass: '2' }));
});

test('the Foreign section is not a movie category', () => {
  assert.deepEqual(movieCategoryIds([14, 36, 44, 999, '47']), [14, 47]);
});

test('movie categories: defaults, choices and the Foreign switch, always with anime', () => {
  assert.deepEqual(movieCategories({}), [...DEFAULT_MOVIE_CATEGORIES, 34, 36]);
  assert.deepEqual(movieCategories({ movieCats: [14] }), [14, 34, 36]);
  assert.deepEqual(movieCategories({ movieCats: [14], foreignMovies: false }), [14, 34]);
  assert.deepEqual(movieCategories({ movieCats: [] }), [...DEFAULT_MOVIE_CATEGORIES, 34, 36], 'empty means default');
});

test('maxResults treats the old default of 8 as unset', () => {
  assert.equal(maxResults({}), 100);
  assert.equal(maxResults({ max: 8 }), 100);
  assert.equal(maxResults({ max: 50 }), 50);
});

test('updateSettings keeps blank credentials and applies changes', () => {
  const saved = { tluid: '1', tlpass: '2', rss: 'k', movieCats: [14] };
  const next = updateSettings(saved, { tluid: '', tlpass: '', rss: '', movieCats: [47, 36], foreignTv: false, max: '60' });
  assert.equal(next.tluid, '1');
  assert.equal(next.rss, 'k');
  assert.deepEqual(next.movieCats, [47]);
  assert.equal(next.foreignTv, false);
  assert.equal(next.max, 60);
  assert.deepEqual(saved.movieCats, [14], 'the saved object is not mutated');
});

test('updateSettings can delete one kind of login', () => {
  const saved = { u: 'a', p: 'b', tluid: '1', tlpass: '2' };
  assert.deepEqual(updateSettings(saved, { deleteLogin: 'password' }), { tluid: '1', tlpass: '2' });
  assert.deepEqual(updateSettings(saved, { deleteLogin: 'cookies' }), { u: 'a', p: 'b' });
});

test('publicView never contains credentials', () => {
  const view = publicView({ u: 'u-secret', p: 'p-secret', tluid: 'id-secret', tlpass: 'c-secret', rss: 'k-secret' });
  assert.deepEqual(Object.keys(view).sort(), ['foreignMovies', 'foreignTv', 'hasCookies', 'hasPassword', 'max', 'mode', 'movieCats']);
  assert.ok(!JSON.stringify(view).includes('secret'));
  assert.equal(view.mode, 'cookies');
  assert.equal(view.hasPassword, true);
});
