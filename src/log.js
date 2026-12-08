'use strict';
// Logs go to stderr so stdout stays free for the startup line. Tokens and credentials are never logged.
// Parts of a message can come from a request or the tracker, so line breaks are removed: one call, one line.
const log = (tag, ...args) => console.error(`[${tag}]`, ...args.map((a) => String(a).replace(/[\r\n]+/g, ' ')));

module.exports = { log };
