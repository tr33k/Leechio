'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { describe, sameShow, coversAnimeEpisode, pickAnimeFile } = require('../src/anime');

const video = (episode, imdbSeason, imdbEpisode, absoluteEpisode) =>
  ({ id: `kitsu:1:${episode}`, imdbSeason, imdbEpisode, absoluteEpisode });
const frieren2 = describe({
  name: 'Sousou no Frieren 2nd Season',
  aliases: ["Frieren: Beyond Journey's End Season 2"],
  videos: [video(8, 2, 8, 36), video(9, 2, 9, 37)],
}, 9);
const aotFinal2 = describe({
  name: 'Attack on Titan: The Final Season Part 2',
  videos: [video(1, 4, 17, 76), video(2, 4, 18, 77)],
}, 1);
const torrent = (...paths) => ({ files: paths.map((path, idx) => ({ idx, path, length: 100 })) });

test('a Kitsu entry is known by all its episode numbers', () => {
  assert.deepEqual(frieren2.names, ['Sousou no Frieren', "Frieren: Beyond Journey's End"]);
  assert.equal(frieren2.season, 2);
  assert.equal(frieren2.absolute, 37);
  assert.equal(aotFinal2.part, 2);
  assert.equal(aotFinal2.inSeason, 17);
});

test('release names are matched however the group numbers them', () => {
  assert.ok(coversAnimeEpisode('[SubsPlease] Sousou no Frieren S2 - 09 (1080p) [A3A99C65]', frieren2));
  assert.ok(coversAnimeEpisode('Frieren Beyond Journeys End S02E09 1080p WEB-DL', frieren2));
  assert.ok(coversAnimeEpisode('Frieren Beyond Journeys End S02 1080p CR WEB-DL', frieren2));
  assert.ok(coversAnimeEpisode('[SubsPlease] Sousou no Frieren - 37 (1080p)', frieren2));
  assert.ok(!coversAnimeEpisode('[SubsPlease] Sousou no Frieren S2 - 03 (1080p)', frieren2));
  assert.ok(!coversAnimeEpisode('Frieren Beyond Journeys End S01E09 1080p', frieren2));
  assert.ok(!coversAnimeEpisode('Frieren Beyond Journeys End S01 1080p BluRay', frieren2));
  assert.ok(!coversAnimeEpisode('[SCY] Attack on Titan The Final Season Part 1 (BD 1080p)', aotFinal2));
  assert.ok(coversAnimeEpisode('Attack on Titan The Final Season Part 2 1080p BD Remux', aotFinal2));
});

test('a name search does not pick up spin-offs', () => {
  const names = ['Attack on Titan'];
  assert.ok(sameShow('Attack on Titan S01 1080p BluRay', names));
  assert.ok(sameShow('[OZR] Attack on Titan The Final Season Part 1 (BD 1080p)', names));
  assert.ok(sameShow("Frieren Beyond Journey's End (2023) S01 1080p", frieren2.names));
  assert.ok(!sameShow('Attack on Titan Junior High S01E01 1080p', names));
});

test('the episode file is picked by season tag, or by bare number', () => {
  const tagged = torrent('S04E16-Above.mkv', 'S04E17-Judgment.mkv', 'S04OP02-The Rumbling.mkv');
  assert.equal(pickAnimeFile(tagged, aotFinal2).idx, 1);

  const fansub = torrent('[G] Show - 08 (BD) [AB].mkv', '[G] Show - 09 (BD) [CD].mkv', 'Extras/[G] Show - 09 NCOP.mkv');
  assert.equal(pickAnimeFile(fansub, frieren2).idx, 1);

  const seasons = torrent('Season 1/09 - Old.mkv', 'Season 2/09 - New.mkv');
  assert.equal(pickAnimeFile(seasons, frieren2).idx, 1);

  assert.equal(pickAnimeFile(torrent('Show.S01E09.mkv'), frieren2), null);
});
