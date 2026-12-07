'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { matchesMovie, coversEpisode, isSingleEpisode, resolution, qualityFlags } = require('../src/release');

test('matchesMovie: title and year', () => {
  const inception = { name: 'Inception', year: 2010 };
  assert.ok(matchesMovie('Inception.2010.1080p.BluRay.x264-GRP', inception));
  assert.ok(matchesMovie('Inception 2009 720p', inception), 'a year off by one is fine');
  assert.ok(matchesMovie('Inception.1080p.WEB-DL', inception), 'no year in the name');
  assert.ok(!matchesMovie('Inception.1995.1080p', inception), 'a different year is a remake');
  assert.ok(!matchesMovie('Interstellar.2014.1080p', inception));
});

test('matchesMovie: resolutions are not mistaken for years', () => {
  assert.ok(matchesMovie('Dune.2160p.WEB-DL', { name: 'Dune', year: 2021 }));
  assert.ok(matchesMovie('Dune.1080p.WEB-DL', { name: 'Dune', year: 2021 }));
});

test('coversEpisode: single episodes', () => {
  const show = { name: 'Severance', season: 1, episode: 3 };
  assert.ok(coversEpisode('Severance S01E03 1080p WEB-DL', show));
  assert.ok(!coversEpisode('Severance S01E04 1080p WEB-DL', show));
  assert.ok(!coversEpisode('Severance S02E03 1080p WEB-DL', show));
  assert.ok(coversEpisode('Severance S01E01-E04 1080p', show), 'multi-episode release');
});

test('coversEpisode: season packs and boxsets', () => {
  const show = { name: 'Breaking Bad', season: 2, episode: 5 };
  assert.ok(coversEpisode('Breaking Bad S02 1080p NF WEB-DL', show));
  assert.ok(!coversEpisode('Breaking Bad S03 1080p NF WEB-DL', show));
  assert.ok(coversEpisode('Breaking Bad (2008) S01-S05 + Extras 1080p', show), 'season range');
  assert.ok(!coversEpisode('Breaking Bad S03-S05 1080p', show));
  assert.ok(coversEpisode('Breaking Bad Complete 1080p BluRay', show), 'unlabelled complete pack');
  assert.ok(!coversEpisode('Better Call Saul S02 1080p', show), 'other show');
});

test('isSingleEpisode tells a pack from an episode', () => {
  assert.ok(isSingleEpisode('Show.S01E03.1080p', 1, 3));
  assert.ok(!isSingleEpisode('Show.S01.1080p', 1, 3));
  assert.ok(!isSingleEpisode('Show.S01E13.1080p', 1, 3), 'E13 is not E3');
});

test('resolution and quality flags', () => {
  assert.equal(resolution('Movie.2160p.UHD'), '2160p');
  assert.equal(resolution('Movie 4K HDR'), '2160p');
  assert.equal(resolution('Movie.DVDRip'), 'SD');
  assert.equal(qualityFlags('Movie.2160p.WEB-DL.HDR.x265'), 'HDR HEVC WEB');
  assert.equal(qualityFlags('Movie.1080p.BluRay.REMUX'), 'REMUX BluRay');
});
