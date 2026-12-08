'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { openStore } = require('../src/store');
const { createServer } = require('../src/server');

const get = (port, headers = {}) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: '/configure', headers }, (res) => {
    res.resume();
    resolve(res);
  }).on('error', reject);
});

test('ids that are not Stremio ids never reach the tracker', async (t) => {
  const store = openStore(fs.mkdtempSync(path.join(os.tmpdir(), 'tl-server-')));
  const token = store.create({ rss: 'abc' });
  const server = createServer({ store });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/${token}`;
  const real = globalThis.fetch;
  const outgoing = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    outgoing.push(String(url));
    throw new Error('no network in tests');
  });

  for (const bad of ['movie/tt1%3Fx=1.json', 'movie/..%23.json', 'other/tt1375666.json', 'series/kitsu:abc.json']) {
    assert.deepEqual(await (await real(`${base}/stream/${bad}`)).json(), { streams: [] });
  }
  assert.equal((await real(`${base}/play/1%3Fx/video.mkv`)).status, 404);
  assert.deepEqual(outgoing, []);
});

test('only the addon\'s own pages can stop, delete or change seeding', async (t) => {
  const store = openStore(fs.mkdtempSync(path.join(os.tmpdir(), 'tl-server-')));
  const server = createServer({ store });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const real = globalThis.fetch;
  const outgoing = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    outgoing.push(String(url).replace(/^http:\/\/[^/]+/, ''));
    return new Response('{}');
  });
  const post = async (route, body, headers) =>
    (await real(`${base}${route}`, { method: 'POST', body: JSON.stringify(body), headers })).status;
  const hash = 'a'.repeat(40);

  assert.equal(await post('/torrent', { action: 'delete', hash }, { origin: 'https://example.com' }), 403);
  assert.equal(await post('/seeding', { ratio: 1 }, { origin: 'null' }), 403);
  assert.equal(await post('/torrent', { action: 'tune', hash }), 400);
  assert.equal(await post('/torrent', { action: 'delete', hash: '../x' }), 400);
  assert.deepEqual(outgoing, []);

  assert.equal(await post('/torrent', { action: 'resume', hash }, { origin: base }), 200);
  assert.equal(await post('/seeding', { ratio: 1 }), 200);
  assert.deepEqual(outgoing, [`/start?hash=${hash}`, '/settings']);
});

test('the setup page opens the saved settings, but only for a loopback host name', async (t) => {
  const store = openStore(fs.mkdtempSync(path.join(os.tmpdir(), 'tl-server-')));
  const server = createServer({ store });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const { port } = server.address();

  assert.equal((await get(port)).statusCode, 200); // nothing saved yet

  const token = store.create({ rss: 'abc' });
  assert.equal((await get(port)).headers.location, `/${token}/configure`);
  assert.equal((await get(port, { host: 'example.com' })).statusCode, 200);
  assert.equal((await get(port, { 'x-forwarded-for': '203.0.113.5' })).statusCode, 200);
});
