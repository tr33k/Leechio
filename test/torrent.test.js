'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { parseTorrent } = require('../src/torrent');

// Minimal bencoder, just enough to build test torrents.
function bencode(v) {
  if (Buffer.isBuffer(v)) return Buffer.concat([Buffer.from(`${v.length}:`), v]);
  if (typeof v === 'string') return bencode(Buffer.from(v));
  if (typeof v === 'number') return Buffer.from(`i${v}e`);
  if (Array.isArray(v)) return Buffer.concat([Buffer.from('l'), ...v.map(bencode), Buffer.from('e')]);
  const keys = Object.keys(v).sort();
  return Buffer.concat([Buffer.from('d'), ...keys.flatMap((k) => [bencode(k), bencode(v[k])]), Buffer.from('e')]);
}

test('parses a single-file torrent and computes its infohash', () => {
  const info = { name: 'movie.mkv', length: 1234, 'piece length': 16384, pieces: Buffer.alloc(20) };
  const raw = bencode({ announce: 'http://tracker.example/announce', info });
  const t = parseTorrent(raw);
  assert.equal(t.name, 'movie.mkv');
  assert.equal(t.pieceLength, 16384);
  assert.equal(t.announce, 'http://tracker.example/announce');
  assert.deepEqual(t.files, [{ idx: 0, path: 'movie.mkv', length: 1234 }]);
  assert.equal(t.infoHash, crypto.createHash('sha1').update(bencode(info)).digest('hex'));
});

test('parses a multi-file torrent', () => {
  const info = {
    name: 'Show.S01',
    'piece length': 65536,
    pieces: Buffer.alloc(20),
    files: [
      { length: 100, path: ['Show.S01E01.mkv'] },
      { length: 200, path: ['Extras', 'making-of.mkv'] },
    ],
  };
  const t = parseTorrent(bencode({ info }));
  assert.deepEqual(t.files.map((f) => f.path), ['Show.S01E01.mkv', 'Extras/making-of.mkv']);
  assert.deepEqual(t.files.map((f) => f.idx), [0, 1]);
});

test('rejects input that is not a torrent', () => {
  assert.throws(() => parseTorrent(Buffer.from('this is not bencode')));
  assert.throws(() => parseTorrent(bencode({ hello: 'world' })), /not a torrent/);
  assert.throws(() => parseTorrent(Buffer.from('d4:infod')), /malformed/);
});
