'use strict';
// Logs go to stderr so stdout stays free for the startup line. Tokens and credentials are never logged.
const log = (tag, ...args) => console.error(`[${tag}]`, ...args);

module.exports = { log };
