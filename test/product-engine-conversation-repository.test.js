'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  validateScope,
  validateKey,
  requiredId,
  requiredUpdateId
} = require('../product-engine-conversation-repository');
const {
  APPROVED_MIGRATION_CHECKSUMS,
  assertApprovedMigrationChecksum
} = require('../migrations/runner');

const migrationName = '20261123_product_engine_conversation_sessions.sql';
const migrationPath = path.join(__dirname, '..', 'migrations', migrationName);

test('conversation scope requires all four trusted tenant and Telegram identifiers', () => {
  assert.deepEqual(validateScope({
    botId: 12, projectId: '34', clientId: 56, telegramUserId: '789'
  }), {
    botId: '12', projectId: '34', clientId: '56', telegramUserId: '789'
  });
  for (const scope of [
    null,
    { botId: 12, projectId: 34, clientId: 56 },
    { botId: 0, projectId: 34, clientId: 56, telegramUserId: 789 },
    { botId: 12, projectId: 34, clientId: 56, telegramUserId: 'not-an-id' }
  ]) {
    assert.throws(() => validateScope(scope), TypeError);
  }
});

test('identifiers and flow keys reject malformed or unsafe values', async () => {
  assert.equal(requiredId('9001', 'id'), '9001');
  assert.throws(() => requiredId('-1', 'id'), TypeError);
  assert.equal(requiredUpdateId(0), '0');
  assert.equal(requiredUpdateId('123456'), '123456');
  assert.throws(() => requiredUpdateId('-1'), TypeError);
  assert.equal(validateKey('store.checkout', 'flowKey'), 'store.checkout');
  const { createProductEngineConversationRepository } = require('../product-engine-conversation-repository');
  const repository = createProductEngineConversationRepository({
    pool: {
      connect() {},
      async query() { return { rowCount: 1, rows: [{ botId: '1', projectId: '2', clientId: '3', telegramUserId: '4' }] }; }
    }
  });
  await assert.rejects(repository.createSession({
    scope: { botId: 1, projectId: 2, clientId: 3, telegramUserId: 4 },
    flowKey: 'store.checkout', stepKey: 'collect_items',
    state: { paymentApiToken: 'never-store-this' },
    expiresAt: new Date(Date.now() + 60000)
  }), /Secret material is not allowed/);
  assert.throws(() => validateKey('Store Checkout', 'flowKey'), TypeError);
});

test('conversation repository accepts an end user who is not the customer-bot owner', async () => {
  const { createProductEngineConversationRepository } = require('../product-engine-conversation-repository');
  const calls = [];
  const repository = createProductEngineConversationRepository({
    pool: {
      connect() {},
      async query(sql, values) {
        calls.push({ sql, values });
        if (sql.includes('SELECT b.id AS "botId"')) {
          return { rowCount: 1, rows: [{ botId: '12', projectId: '34', clientId: '56' }] };
        }
        return { rowCount: 0, rows: [] };
      }
    }
  });
  const session = await repository.getSession({
    botId: '12', projectId: '34', clientId: '56', telegramUserId: '789'
  });
  assert.equal(session, null);
  assert.match(calls[0].sql, /JOIN clients c ON c\.id = b\.client_id/);
  assert.doesNotMatch(calls[0].sql, /c\.telegram_user_id = \$2/);
  assert.deepEqual(calls[0].values, ['12']);
  assert.deepEqual(calls[1].values, ['12', '34', '56', '789']);
});

test('conversation migration is checksum-approved and included in the runner manifest', () => {
  const sql = fs.readFileSync(migrationPath, 'utf8');
  assert.ok(APPROVED_MIGRATION_CHECKSUMS[migrationName]);
  assert.equal(assertApprovedMigrationChecksum(migrationName, sql), APPROVED_MIGRATION_CHECKSUMS[migrationName]);
});

test('conversation outbox fencing migration is checksum-approved and enforces lease invariants', () => {
  const name = '20261123_product_engine_conversation_outbox_fencing.sql';
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', name), 'utf8');
  assert.ok(APPROVED_MIGRATION_CHECKSUMS[name]);
  assert.equal(assertApprovedMigrationChecksum(name, sql), APPROVED_MIGRATION_CHECKSUMS[name]);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS lease_generation BIGINT NOT NULL DEFAULT 0/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS max_attempts INTEGER NOT NULL DEFAULT 8/);
  assert.match(sql, /product_engine_conversation_outbox_lock_consistency/);
  assert.match(sql, /product_engine_conversation_outbox_pending_claim_idx/);
  assert.match(sql, /product_engine_conversation_outbox_expired_lease_idx/);
  assert.match(sql, /BEGIN;/);
  assert.match(sql, /COMMIT;\s*$/);
  assert.doesNotMatch(sql, /\bDROP\s+(TABLE|COLUMN|SCHEMA)\b/i);
});

test('conversation migration enforces tenant ownership, active-flow uniqueness and durable update/outbox records', () => {
  const sql = fs.readFileSync(migrationPath, 'utf8');
  assert.match(sql, /FOREIGN KEY \(bot_id, project_id, client_id\)\s+REFERENCES telegram_bots\(id, project_id, client_id\)/);
  assert.match(sql, /product_engine_sessions_active_scope_uq/);
  assert.match(sql, /WHERE status = 'active'/);
  assert.match(sql, /UNIQUE \(bot_id, update_id\)/);
  assert.match(sql, /payload_sha256/);
  assert.match(sql, /product_engine_conversation_outbox/);
  assert.match(sql, /UNIQUE \(dedupe_key\)/);
  assert.match(sql, /FOREIGN KEY \(session_id, bot_id, project_id, client_id, telegram_user_id\)/);
  assert.match(sql, /BEGIN;/);
  assert.match(sql, /COMMIT;\s*$/);
  assert.doesNotMatch(sql, /\bDROP\s+(TABLE|COLUMN|SCHEMA)\b/i);
  assert.doesNotMatch(sql, /\bTRUNCATE\b/i);
  assert.doesNotMatch(sql, /\bDELETE\s+FROM\b/i);
});


test('outbox failure persistence stores a fixed safe summary instead of provider error text', async () => {
  let captured;
  const repository = require('../product-engine-conversation-repository')
    .createProductEngineConversationRepository({
      pool: {
        connect() { throw new Error('connect must not be called'); },
        async query(sql, params) {
          captured = { sql, params };
          return { rowCount: 1, rows: [{ id: '41', status: 'pending' }] };
        }
      }
    });
  await repository.failOutbox({
    id: '41',
    workerId: 'worker-safe-error',
    leaseGeneration: '2',
    error: new Error('provider failed bot123:SECRET Authorization: Bearer private-value'),
    retryDelaySeconds: 5,
    leaseSeconds: 30
  });
  assert.match(captured.sql, /last_error = \$4/);
  assert.equal(captured.params[3], 'Outbox delivery failed');
  assert.doesNotMatch(captured.params[3], /SECRET|private-value|bot123/);
});
