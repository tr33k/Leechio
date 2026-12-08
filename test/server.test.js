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
