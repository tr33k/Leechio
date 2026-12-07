'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { pickVideo, pickEpisode } = require('../src/files');

const torrent = (...entries) => ({
  files: entries.map(([p, length], idx) => ({ idx, path: p, length })),
});

test('pickVideo takes the largest video file', () => {
  const t = torrent(['Movie/Movie.mkv', 8e9], ['Movie/Sample/sample.mkv', 5e7], ['Movie/Movie.nfo', 1e3], ['Movie/extras.mp4', 1e8]);
  assert.equal(pickVideo(t).path, 'Movie/Movie.mkv');
});

test('pickVideo prefers the real video over a larger sample', () => {
  const t = torrent(['Movie.sample.mkv', 9e9], ['Movie.mkv', 2e9]);
  assert.equal(pickVideo(t).path, 'Movie.mkv');
});

test('pickVideo falls back to the first file when nothing looks like video', () => {
  assert.equal(pickVideo(torrent(['a.bin', 10], ['b.bin', 20])).path, 'a.bin');
});

test('pickEpisode finds SxxEyy in a season pack', () => {
  const t = torrent(['Show.S01/Show.S01E01.mkv', 1e9], ['Show.S01/Show.S01E02.mkv', 1e9], ['Show.S01/Show.S01E10.mkv', 1e9]);
  assert.equal(pickEpisode(t, 1, 2).idx, 1);
  assert.equal(pickEpisode(t, 1, 1).idx, 0, 'E1 must not match E10');
  assert.equal(pickEpisode(t, 1, 10).idx, 2);
  assert.equal(pickEpisode(t, 1, 3), null);
});

test('pickEpisode understands 1x02 and bare E02 names', () => {
  assert.equal(pickEpisode(torrent(['Show 1x02.mkv', 1e9]), 1, 2).idx, 0);
  assert.equal(pickEpisode(torrent(['Season 1/E02.mkv', 1e9], ['Season 1/E03.mkv', 1e9]), 1, 3).idx, 1);
});

test('pickEpisode ignores samples', () => {
  const t = torrent(['Show.S01E02.sample.mkv', 5e7]);
  assert.equal(pickEpisode(t, 1, 2), null);
});
