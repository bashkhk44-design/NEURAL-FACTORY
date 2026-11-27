'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Module = require('node:module');

const poolStats = { instances: 0, queries: 0, connects: 0 };

class NoConnectionPool {
  constructor() {
    poolStats.instances += 1;
  }

  on() {
    return this;
  }

  async query() {
    poolStats.queries += 1;
    throw new Error('Database access is forbidden in db encryption unit tests');
  }

  async connect() {
    poolStats.connects += 1;
    throw new Error('Database access is forbidden in db encryption unit tests');
  }
}

// db.js creates Pool instances at import time. Supply a local stub and a
// disposable-looking URL so the production decryptToken can be imported
// without opening or even attempting a database connection.
const originalLoad = Module._load;
const previousTarget = process.env.BOSS_DATABASE_TARGET;
const previousStagingUrl = process.env.STAGING_DATABASE_URL;
process.env.BOSS_DATABASE_TARGET = 'staging';
process.env.STAGING_DATABASE_URL = 'postgres://unit-test:unit-test@127.0.0.1:5432/neondb';

Module._load = function(request, parent, isMain) {
  if (request === 'pg') return { Pool: NoConnectionPool };
  return originalLoad.call(this, request, parent, isMain);
};

let decryptToken;
try {
  ({ decryptToken } = require('../db'));
} finally {
  Module._load = originalLoad;
  if (previousTarget === undefined) delete process.env.BOSS_DATABASE_TARGET;
  else process.env.BOSS_DATABASE_TARGET = previousTarget;
  if (previousStagingUrl === undefined) delete process.env.STAGING_DATABASE_URL;
  else process.env.STAGING_DATABASE_URL = previousStagingUrl;
}

function encryptProductionCompatibleToken(token, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(token, 'utf8'),
    cipher.final()
  ]).toString('base64');

  return {
    token_ciphertext: ciphertext,
    token_iv: iv.toString('hex'),
    token_auth_tag: cipher.getAuthTag().toString('hex')
  };
}

function withEncryptionKey(key, callback) {
  const previous = process.env.BOTS_ENCRYPTION_KEY;
  process.env.BOTS_ENCRYPTION_KEY = key;
  try {
    callback();
  } finally {
    if (previous === undefined) delete process.env.BOTS_ENCRYPTION_KEY;
    else process.env.BOTS_ENCRYPTION_KEY = previous;
  }
}

test('production decryptToken decrypts a valid AES-256-GCM Telegram token', () => {
  const key = Buffer.alloc(32, 0x5a);
  const token = 'telegram-production-decryptToken-test';
  const record = encryptProductionCompatibleToken(token, key);

  withEncryptionKey(key.toString('hex'), () => {
    assert.equal(decryptToken(record), token);
  });
});

test('production decryptToken rejects a tampered AES-256-GCM authentication tag', () => {
  const key = Buffer.alloc(32, 0x6b);
  const record = encryptProductionCompatibleToken('must-not-decrypt', key);
  const tag = Buffer.from(record.token_auth_tag, 'hex');
  tag[0] ^= 0x01;
  const tamperedRecord = { ...record, token_auth_tag: tag.toString('hex') };

  withEncryptionKey(key.toString('hex'), () => {
    assert.throws(
      () => decryptToken(tamperedRecord),
      /authenticate|Unsupported state/i
    );
  });
});

test('production decryptToken rejects missing or malformed encryption keys', () => {
  const key = Buffer.alloc(32, 0x7c);
  const record = encryptProductionCompatibleToken('key-validation-test', key);

  withEncryptionKey('', () => {
    assert.throws(() => decryptToken(record), /BOTS_ENCRYPTION_KEY/);
  });
  withEncryptionKey('not-a-64-character-hex-key', () => {
    assert.throws(() => decryptToken(record), /BOTS_ENCRYPTION_KEY/);
  });
});

test('production decryptToken tests never query or connect to PostgreSQL', () => {
  assert.equal(poolStats.instances, 2);
  assert.equal(poolStats.queries, 0);
  assert.equal(poolStats.connects, 0);
});
