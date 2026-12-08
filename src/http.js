'use strict';
// Small HTTP helpers shared by the route handlers.
const os = require('os');

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function sendJson(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(value));
}

function sendHtml(res, html) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(text);
}

const stripV4Prefix = (addr) => (addr || '').replace(/^::ffff:/, '');

/** True when the request comes from this machine (loopback, or one of its own addresses). */
function isLocalRequest(req) {
  const own = new Set(['127.0.0.1', '::1']);
  for (const list of Object.values(os.networkInterfaces())) for (const nic of list) own.add(nic.address);
  return own.has(stripV4Prefix(req.socket.remoteAddress));
}

/**
 * True when the page was asked for by a loopback name, and not through a proxy. Anything that reveals a
 * token needs this too: another site's host name can be pointed at 127.0.0.1.
 */
const isLoopbackHost = (req) =>
  /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(req.headers.host || '') && !req.headers['x-forwarded-for'];

/** For requests that change or delete things: only the addon's own pages, never another web site. */
const isOwnPage = (req) =>
  isLoopbackHost(req) && (!req.headers.origin || req.headers.origin === `http://${req.headers.host}`);

module.exports = { readBody, sendJson, sendHtml, sendText, isLocalRequest, isLoopbackHost, isOwnPage, stripV4Prefix };
