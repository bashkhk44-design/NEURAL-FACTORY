'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// These tests replace every database operation with an in-memory mock. The
// pg Pool still validates its configuration at module load, so provide a
// syntactically valid, unreachable local URL only when CI has no database URL.
const originalDatabaseUrl = process.env.DATABASE_URL;
if (!originalDatabaseUrl) {
  process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test';
}
const db = require('../db');
if (!originalDatabaseUrl) {
  delete process.env.DATABASE_URL;
}

const projectDb = require('../project-db');

test('saveIntakeSession redacts secret values before database persistence', async () => {
  const original = db.pool.query;
  let params;
  db.pool.query = async (_sql, values) => {
    params = values;
    return { rowCount: 1, rows: [{ data: JSON.parse(values[3]) }] };
  };
  try {
    await projectDb.saveIntakeSession({
      telegramUserId: '100',
      projectId: 7,
      step: 'features',
      data: { description: 'Store', apiKey: 'sk_test_12345678901234567890' }
    });
    assert.equal(params[3].includes('sk_test_'), false);
    assert.match(params[3], /\[REDACTED\]/);
  } finally {
    db.pool.query = original;
  }
});

test('addConversationMessage redacts content and metadata before database persistence', async () => {
  const original = db.pool.query;
  let params;
  db.pool.query = async (_sql, values) => {
    params = values;
    return { rowCount: 1, rows: [{ content: values[3], metadata: JSON.parse(values[4]) }] };
  };
  try {
    await projectDb.addConversationMessage({
      telegramUserId: '100',
      projectId: 7,
      role: 'client',
      content: 'Please use Bearer abc.def.ghi',
      metadata: { accessToken: 'raw-access-token' }
    });
    assert.doesNotMatch(params[3], /Bearer abc/);
    assert.equal(params[4].includes('raw-access-token'), false);
    assert.match(params[3], /Bearer \[REDACTED\]/);
  } finally {
    db.pool.query = original;
  }
});

test('logProjectEvent redacts secret details before database persistence', async () => {
  const original = db.pool.query;
  let params;
  db.pool.query = async (_sql, values) => {
    params = values;
    return { rowCount: 1, rows: [{ details: JSON.parse(values[3]) }] };
  };
  try {
    await projectDb.logProjectEvent({
      telegramUserId: '100',
      projectId: 7,
      eventType: 'customer.note',
      details: { note: 'Bearer abc.def.ghi', nested: { apiKey: 'raw-secret-value' } }
    });
    assert.equal(params[3].includes('raw-secret-value'), false);
    assert.doesNotMatch(params[3], /Bearer abc/);
    assert.match(params[3], /REDACTED/);
  } finally {
    db.pool.query = original;
  }
});

test('saveProjectSpec redacts nested credentials before writing the spec JSON', async () => {
  const original = db.pool.connect;
  let insertParams;
  const client = {
    async query(sql, params) {
      if (/^\s*INSERT INTO project_specs/.test(sql)) {
        insertParams = params;
        return { rows: [{ id: 1, spec: JSON.parse(params[1]) }] };
      }
      if (/SELECT p\.id/.test(sql)) return { rowCount: 1, rows: [{ id: 7 }] };
      return { rowCount: 1, rows: [] };
    },
    release() {}
  };
  db.pool.connect = async () => client;
  try {
    await projectDb.saveProjectSpec({
      telegramUserId: '100',
      projectId: 7,
      spec: { description: 'Store', credentials: { password: 'do-not-persist' } }
    });
    assert.equal(insertParams[1].includes('do-not-persist'), false);
    assert.match(insertParams[1], /\[REDACTED\]/);
  } finally {
    db.pool.connect = original;
  }
});


test('clarification delivery failure redacts provider credentials before database persistence', async () => {
  const { markClientClarificationDeliveryFailed } = require('../project-spec-clarifications');
  let params;
  await markClientClarificationDeliveryFailed({
    pool: { query: async (_sql, values) => { params = values; return { rowCount: 1, rows: [] }; } },
    requestId: 17,
    reason: 'Telegram send failed: Bearer abc.def.ghi'
  });
  assert.doesNotMatch(params[1], /abc\.def\.ghi/);
  assert.match(params[1], /Bearer \[REDACTED\]/);
});
