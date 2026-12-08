'use strict';
// Encrypted settings store.
//
// Stremio syncs the URLs of installed addons to its servers, so credentials must never be part of
// the addon URL. Each install gets a random token; the settings behind it (login, RSS key, options)
// are kept in users.json, sealed with AES-256-GCM using a key that never leaves this machine.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const IV_BYTES = 12;
const TAG_BYTES = 16;

function openStore(dir) {
  fs.mkdirSync(dir, { recursive: true });

  const keyFile = path.join(dir, 'secret.key');
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(32), { mode: 0o600 });
  const key = fs.readFileSync(keyFile);

  const usersFile = path.join(dir, 'users.json');
  // A UTF-8 byte order mark is stripped in case the file was edited with a tool that adds one.
  const sealed = fs.existsSync(usersFile)
    ? JSON.parse(fs.readFileSync(usersFile, 'utf8').replace(/^﻿/, ''))
    : {};

  const seal = (value) => {
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
  };

  const unseal = (text) => {
    const buf = Buffer.from(text, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, IV_BYTES));
    decipher.setAuthTag(buf.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return JSON.parse(Buffer.concat([decipher.update(buf.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]));
  };

  const persist = () => fs.writeFileSync(usersFile, JSON.stringify(sealed), { mode: 0o600 });

  return {
    /** Stores settings under a new random token and returns the token. */
    create(settings) {
      const token = crypto.randomBytes(24).toString('base64url');
      sealed[token] = seal(settings);
      persist();
      return token;
    },
    /** Returns the settings for a token. Throws if the token is unknown. */
    get(token) {
      if (!Object.hasOwn(sealed, token)) throw new Error('unknown token');
      return unseal(sealed[token]);
    },
    /** Replaces the settings of an existing token. */
    set(token, settings) {
      if (!Object.hasOwn(sealed, token)) throw new Error('unknown token');
      sealed[token] = seal(settings);
      persist();
    },
    /** The newest token whose settings can still be read, or null. */
    latest() {
      return Object.keys(sealed).reverse().find((token) => {
        try { return !!unseal(sealed[token]); } catch { return false; }
      }) || null;
    },
    /** True until the first install has saved settings. */
    isEmpty: () => Object.keys(sealed).length === 0,
  };
}

module.exports = { openStore };
