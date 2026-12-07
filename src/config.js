'use strict';
// Paths and runtime options. Everything can be overridden with environment variables.
const path = require('path');

const ROOT = path.join(__dirname, '..');

module.exports = {
  ROOT,
  /** Port the addon listens on. */
  PORT: Number(process.env.PORT) || 7000,
  /** Interface to bind. Loopback by default: Stremio on the same machine is the only client. */
  HOST: process.env.HOST || '127.0.0.1',
  /** Where the encrypted settings live. */
  DATA_DIR: process.env.TL_DATA_DIR || path.join(ROOT, 'data'),
  /** HTML pages served by the addon. */
  WEB_DIR: path.join(ROOT, 'web'),
  /** The Python streaming engine, started and proxied by the addon. */
  ENGINE_PORT: Number(process.env.ENGINE_PORT) || 7100,
  /** Set to use an engine that is managed outside this process. */
  ENGINE_URL: process.env.ENGINE_URL || null,
};
