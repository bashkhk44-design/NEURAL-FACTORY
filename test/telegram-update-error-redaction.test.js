'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTelegramUpdateHandler } = require('../telegram-update-handler');

test('Telegram webhook persists a fixed safe failure summary while preserving the original retry error', async () => {
  const calls = [];
  const original = new Error('provider token SECRET_VALUE authorization: Bearer abc123');
  const pool = {
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      if (String(sql).includes("SET state = 'processing'")) {
        return {
          rowCount: 1,
          rows: [{
            payload: { update_id: 44, message: { text: '/start' } },
            id: 77,
            name: 'Redaction Test Bot',
            token_ciphertext: 'ciphertext',
            token_iv: 'iv',
            token_auth_tag: 'tag'
          }]
        };
      }
      if (String(sql).includes("SET state = 'failed'")) return { rowCount: 1, rows: [] };
      throw new Error('Unexpected SQL in redaction test');
    }
  };

  const handler = createTelegramUpdateHandler({
    pool,
    decryptToken() { throw original; },
    botFactory() {
      throw new Error('Bot factory must not run when token decryption fails');
    }
  });

  await assert.rejects(
    handler(
      { id: 88, locked_by: 'redaction-worker', payload: { botId: 77, updateId: 44 } },
      { workerId: 'redaction-worker' }
    ),
    error => error === original
  );

  const failureWrite = calls.find(call => call.sql.includes("SET state = 'failed'"));
  assert.ok(failureWrite, 'failed update must remain retryable through the existing failure path');
  assert.equal(failureWrite.params[4], 'Telegram update handling failed');
  assert.doesNotMatch(JSON.stringify(failureWrite.params), /SECRET_VALUE|abc123/);
});
