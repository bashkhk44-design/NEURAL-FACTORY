'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  createProductEngineResultNotificationRepository,
  requiredId
} = require('../product-engine-result-notification-repository');
const {
  APPROVED_MIGRATION_CHECKSUMS,
  assertApprovedMigrationChecksum
} = require('../migrations/runner');

const migrationName = '20261123_product_engine_result_notifications.sql';

test('notification repository validates identifiers and requires a PostgreSQL pool', () => {
  assert.equal(requiredId('12', 'id'), '12');
  assert.throws(() => requiredId('0', 'id'), TypeError);
  assert.throws(() => requiredId('-2', 'id'), TypeError);
  assert.throws(() => createProductEngineResultNotificationRepository({ pool: {} }), /PostgreSQL pool/);
});

test('notification claim uses transactional SKIP LOCKED and increments a separate lease generation', async () => {
  const calls = [];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (/SELECT id\s+FROM product_engine_result_notifications/.test(sql)) {
        return { rowCount: 1, rows: [{ id: '51' }] };
      }
      if (/RETURNING id, source_dispatch_outbox_id/.test(sql)) {
        return { rowCount: 1, rows: [{ id: '51', lease_generation: '3' }] };
      }
      return { rowCount: 0, rows: [] };
    },
    release() { calls.push({ sql: 'RELEASE' }); }
  };
  const pool = { async connect() { return client; }, async query() { throw new Error('unexpected pool query'); } };
  const repository = createProductEngineResultNotificationRepository({ pool });
  const rows = await repository.claimNotificationBatch({ workerId: 'notify-1', limit: 4, leaseSeconds: 30 });
  assert.equal(rows.length, 1);
  assert.ok(calls.some(call => /FOR UPDATE SKIP LOCKED/.test(call.sql)));
  assert.ok(calls.some(call => /lease_generation = lease_generation \+ 1/.test(call.sql)));
  assert.ok(calls.some(call => call.sql === 'COMMIT'));
  assert.equal(calls.at(-1).sql, 'RELEASE');
});

test('notification acknowledgement is fenced by owner, generation and unexpired lease', async () => {
  const calls = [];
  const pool = {
    async connect() { throw new Error('unexpected connection'); },
    async query(sql, values) { calls.push({ sql, values }); return { rowCount: 0, rows: [] }; }
  };
  const repository = createProductEngineResultNotificationRepository({ pool });
  assert.equal(await repository.renewNotificationLease({
    id: '7', workerId: 'worker-a', leaseGeneration: '4', leaseSeconds: 30
  }), false);
  assert.equal(await repository.completeNotification({
    id: '7', workerId: 'worker-a', leaseGeneration: '4', leaseSeconds: 30
  }), false);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.match(call.sql, /locked_by = \$2 AND lease_generation = \$3/);
    assert.match(call.sql, /locked_at >= NOW\(\) - \(\$4::int \* INTERVAL '1 second'\)/);
  }
});

test('failure persistence stores only a sanitized error code and uses bounded retry delay', async () => {
  let captured;
  const pool = {
    async connect() { throw new Error('unexpected connection'); },
    async query(sql, values) { captured = { sql, values }; return { rowCount: 0, rows: [] }; }
  };
  const repository = createProductEngineResultNotificationRepository({ pool });
  const result = await repository.failNotification({
    id: '7', workerId: 'worker-a', leaseGeneration: '4',
    error: Object.assign(new Error('sensitive token must not be persisted'), { code: 'telegram_429' }),
    retryDelaySeconds: 20, leaseSeconds: 30
  });
  assert.equal(result, null);
  assert.equal(captured.values[3], 'TELEGRAM_429');
  assert.equal(captured.values[4], 20);
  assert.match(captured.sql, /WHEN \$4 IN \('NOTIFICATION_TARGET_BLOCKED','NOTIFICATION_CREDENTIAL_INVALID'\) THEN 'blocked'/);
  assert.match(captured.sql, /last_error_code = \$4/);
});

test('delivery target revalidates bot ownership, active status and approved release without decrypting credentials', async () => {
  let captured;
  const row = {
    id: '3', project_id: '2', client_id: '1', telegram_user_id: '90001',
    token_ciphertext: 'ciphertext-only', token_iv: 'iv', token_auth_tag: 'tag'
  };
  const pool = {
    async connect() { throw new Error('unexpected connection'); },
    async query(sql, values) { captured = { sql, values }; return { rowCount: 1, rows: [row] }; }
  };
  const repository = createProductEngineResultNotificationRepository({ pool });
  const target = await repository.resolveAuthorizedDeliveryTarget({
    botId: '3', projectId: '2', clientId: '1', telegramUserId: '90001'
  });
  assert.equal(target.token_ciphertext, 'ciphertext-only');
  assert.deepEqual(captured.values, ['3', '2', '1', '90001']);
  assert.match(captured.sql, /b\.active = TRUE/);
  assert.match(captured.sql, /a\.status = 'authorized'/);
  assert.match(captured.sql, /c\.telegram_user_id = \$4/);
  assert.doesNotMatch(captured.sql, /decrypt/i);
});

test('notification migration is present in the approved checksum manifest', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', migrationName), 'utf8');
  assert.ok(APPROVED_MIGRATION_CHECKSUMS[migrationName]);
  assert.equal(
    assertApprovedMigrationChecksum(migrationName, sql),
    APPROVED_MIGRATION_CHECKSUMS[migrationName]
  );
  assert.match(sql, /UNIQUE \(source_dispatch_outbox_id, notification_kind\)/);
  assert.match(sql, /FOREIGN KEY \(source_dispatch_outbox_id, bot_id, project_id, client_id, telegram_user_id\)/);
  assert.match(sql, /FOREIGN KEY \(session_id, bot_id, project_id, client_id, telegram_user_id\)/);
  assert.match(sql, /lease_generation BIGINT NOT NULL DEFAULT 0/);
  assert.match(sql, /FOR UPDATE SKIP LOCKED|CREATE INDEX/);
  assert.match(sql, /BEGIN;/);
  assert.match(sql, /COMMIT;\s*$/);
  assert.doesNotMatch(sql, /\bDROP\s+(TABLE|COLUMN|SCHEMA)\b/i);
  assert.doesNotMatch(sql, /\bTRUNCATE\b/i);
  assert.doesNotMatch(sql, /\bDELETE\s+FROM\b/i);
});
