'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openStore } = require('../src/store');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tl-store-'));

test('settings round-trip through a token', () => {
  const store = openStore(tmp());
  const token = store.create({ tluid: '1', tlpass: 'secret', rss: 'abc' });
  assert.deepEqual(store.get(token), { tluid: '1', tlpass: 'secret', rss: 'abc' });
});

test('set replaces the settings of a token', () => {
  const store = openStore(tmp());
  const token = store.create({ rss: 'old' });
  store.set(token, { rss: 'new' });
  assert.equal(store.get(token).rss, 'new');
});

test('unknown tokens are rejected', () => {
  const store = openStore(tmp());
  assert.throws(() => store.get('nope'), /unknown token/);
  assert.throws(() => store.set('nope', {}), /unknown token/);
  assert.throws(() => store.get('__proto__'), /unknown token/);
});

test('nothing readable is written to disk', () => {
  const dir = tmp();
  openStore(dir).create({ tlpass: 'very-secret-value' });
  const file = fs.readFileSync(path.join(dir, 'users.json'), 'utf8');
  assert.ok(!file.includes('very-secret-value'));
});

test('settings survive a restart, and are unreadable with another key', () => {
  const dir = tmp();
  const token = openStore(dir).create({ rss: 'kept' });
  assert.equal(openStore(dir).get(token).rss, 'kept');

  fs.writeFileSync(path.join(dir, 'secret.key'), Buffer.alloc(32, 7)); // a different key
  assert.throws(() => openStore(dir).get(token));
});

test('isEmpty is true only before the first save', () => {
  const store = openStore(tmp());
  assert.equal(store.isEmpty(), true);
  store.create({});
  assert.equal(store.isEmpty(), false);
});

test('latest returns the newest readable token', () => {
  const dir = tmp();
  const store = openStore(dir);
  assert.equal(store.latest(), null);
  store.create({ rss: 'first' });
  const second = store.create({ rss: 'second' });
  assert.equal(openStore(dir).latest(), second);
});
