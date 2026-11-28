'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const crypto = require('node:crypto');

const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 0x5a);

function encryptTestToken(token) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', TEST_ENCRYPTION_KEY, iv);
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

function decryptTestToken(record) {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    TEST_ENCRYPTION_KEY,
    Buffer.from(record.token_iv, 'hex')
  );
  decipher.setAuthTag(Buffer.from(record.token_auth_tag, 'hex'));
  return Buffer.concat([
    decipher.update(record.token_ciphertext, 'base64'),
    decipher.final()
  ]).toString('utf8');
}
const { createTelegramUpdateHandler } = require('../telegram-update-handler');

const databaseUrl = process.env.DATABASE_URL;
function isDisposableCiDatabase() {
  if (process.env.CI !== 'true' || !databaseUrl) return false;
  try {
    const url = new URL(databaseUrl);
    return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && url.port === '5432'
      && url.pathname === '/neondb';
  } catch {
    return false;
  }
}

const enabled = isDisposableCiDatabase();
if (process.env.CI === 'true' && databaseUrl && !enabled) {
  throw new Error('Refusing Telegram webhook PostgreSQL integration test: CI DATABASE_URL must target the disposable loopback neondb service.');
}

test('Telegram webhook claims require complete AES-256-GCM token material on real PostgreSQL', {
  skip: !enabled && 'requires the disposable loopback neondb PostgreSQL service in CI'
}, async t => {
  const adminPool = new Pool({ connectionString: databaseUrl, max: 1 });
  const schema = 'telegram_webhook_token_' + process.pid + '_' + Date.now();
  let schemaCreated = false;
  let pool;

  try {
    await adminPool.query('CREATE SCHEMA ' + schema);
    schemaCreated = true;
    pool = new Pool({
      connectionString: databaseUrl,
      options: '-c search_path=' + schema,
      max: 2
    });
    await pool.query(String.raw`
      CREATE TABLE client_projects (
        id BIGINT PRIMARY KEY,
        client_id BIGINT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE project_specs (
        project_id BIGINT NOT NULL,
        version INTEGER NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE project_release_candidates (
        id BIGINT PRIMARY KEY,
        project_id BIGINT NOT NULL,
        spec_version INTEGER NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE project_deployment_authorizations (
        release_id BIGINT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE telegram_bots (
        id BIGINT PRIMARY KEY,
        client_id BIGINT NOT NULL,
        project_id BIGINT NOT NULL,
        name TEXT NOT NULL,
        active BOOLEAN NOT NULL,
        update_transport TEXT NOT NULL,
        token_ciphertext TEXT,
        token_iv TEXT,
        token_auth_tag TEXT
      );
      CREATE TABLE bot_inbound_updates (
        id BIGSERIAL PRIMARY KEY,
        bot_id BIGINT NOT NULL,
        update_id BIGINT NOT NULL,
        payload JSONB NOT NULL,
        state TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        locked_at TIMESTAMPTZ,
        locked_by TEXT,
        processed_at TIMESTAMPTZ,
        last_error TEXT,
        UNIQUE (bot_id, update_id)
      );
      CREATE TABLE platform_jobs (
        id BIGINT PRIMARY KEY,
        job_type TEXT NOT NULL,
        status TEXT NOT NULL,
        locked_by TEXT NOT NULL,
        locked_at TIMESTAMPTZ NOT NULL,
        idempotency_key TEXT
      );
    `);

    let nextId = 1;
    async function seedUpdate(invalidField = null, invalidValue = null) {
      const id = nextId++;
      const botId = 100 + id;
      const updateId = 500 + id;
      const jobId = 900 + id;
      const workerId = 'postgres-webhook-worker-' + id;
      const token = {
        token_ciphertext: 'ciphertext-' + id,
        token_iv: 'iv-' + id,
        token_auth_tag: 'tag-' + id
      };
      if (invalidField) token[invalidField] = invalidValue;

      await pool.query(
        `INSERT INTO client_projects (id, client_id, status)
         VALUES ($1, $2, 'spec_approved')`,
        [id, id]
      );
      await pool.query(
        `INSERT INTO project_specs (project_id, version, status)
         VALUES ($1, 1, 'approved')`,
        [id]
      );
      await pool.query(
        `INSERT INTO project_release_candidates (id, project_id, spec_version, status)
         VALUES ($1, $2, 1, 'approved')`,
        [id, id]
      );
      await pool.query(
        `INSERT INTO project_deployment_authorizations (release_id, status)
         VALUES ($1, 'authorized')`,
        [id]
      );
      await pool.query(
        `INSERT INTO telegram_bots
          (id, client_id, project_id, name, active, update_transport,
           token_ciphertext, token_iv, token_auth_tag)
         VALUES ($1, $2, $3, 'Integration bot', TRUE, 'webhook', $4, $5, $6)`,
        [botId, id, id, token.token_ciphertext, token.token_iv, token.token_auth_tag]
      );
      await pool.query(
        `INSERT INTO bot_inbound_updates (bot_id, update_id, payload, state)
         VALUES ($1, $2, $3::jsonb, 'queued')`,
        [botId, updateId, JSON.stringify({ update_id: updateId })]
      );
      await pool.query(
        `INSERT INTO platform_jobs (id, job_type, status, locked_by, locked_at, idempotency_key)
         VALUES ($1, 'telegram.update', 'processing', $2, NOW(), $3)`,
        [jobId, workerId, 'telegram.update:' + botId + ':' + updateId]
      );
      return { botId, updateId, jobId, workerId, token, projectId: id };
    }

    await t.test('complete ciphertext, IV, and authentication tag are claimed and dispatched', async () => {
      const seeded = await seedUpdate();
      const expectedToken = 'real-aes-256-gcm-telegram-test-token';
      const encrypted = encryptTestToken(expectedToken);
      await pool.query(
        `UPDATE telegram_bots
         SET token_ciphertext = $2, token_iv = $3, token_auth_tag = $4
         WHERE id = $1`,
        [seeded.botId, encrypted.token_ciphertext, encrypted.token_iv, encrypted.token_auth_tag]
      );
      let handled = 0;
      const handler = createTelegramUpdateHandler({
        pool,
        decryptToken(record) {
          assert.equal(record.token_ciphertext, encrypted.token_ciphertext);
          assert.equal(record.token_iv, encrypted.token_iv);
          assert.equal(record.token_auth_tag, encrypted.token_auth_tag);
          return decryptTestToken(record);
        },
        botFactory: () => ({
          async init() {},
          async handleUpdate() { handled += 1; }
        })
      });

      const result = await handler({
        id: seeded.jobId,
        locked_by: seeded.workerId,
        payload: { botId: seeded.botId, updateId: seeded.updateId }
      }, { workerId: seeded.workerId });

      assert.deepEqual(result, {
        processed: true, botId: seeded.botId, updateId: seeded.updateId,
        correlationId: 'tg:' + seeded.botId + ':' + seeded.updateId
      });
      assert.equal(handled, 1);
      assert.equal(decryptTestToken(encrypted), expectedToken);
      const state = await pool.query(
        'SELECT state FROM bot_inbound_updates WHERE bot_id = $1 AND update_id = $2',
        [seeded.botId, seeded.updateId]
      );
      assert.equal(state.rows[0].state, 'processed');
    });

    await t.test('rejects a tampered AES-256-GCM authentication tag before bot initialization', async () => {
      const seeded = await seedUpdate();
      const encrypted = encryptTestToken('tamper-detection-token');
      const corruptedTag = Buffer.from(encrypted.token_auth_tag, 'hex');
      corruptedTag[0] ^= 0x01;
      await pool.query(
        `UPDATE telegram_bots
         SET token_ciphertext = $2, token_iv = $3, token_auth_tag = $4
         WHERE id = $1`,
        [seeded.botId, encrypted.token_ciphertext, encrypted.token_iv, corruptedTag.toString('hex')]
      );
      let botFactoryCalls = 0;
      const handler = createTelegramUpdateHandler({
        pool,
        decryptToken: decryptTestToken,
        botFactory() {
          botFactoryCalls += 1;
          return { async init() {}, async handleUpdate() {} };
        }
      });

      await assert.rejects(
        handler({
          id: seeded.jobId,
          locked_by: seeded.workerId,
          payload: { botId: seeded.botId, updateId: seeded.updateId }
        }, { workerId: seeded.workerId }),
        /auth|authenticate|Unsupported state|unable to authenticate/i
      );
      assert.equal(botFactoryCalls, 0, 'tampered tokens must not initialize customer bots');
      const state = await pool.query(
        'SELECT state, attempts, last_error FROM bot_inbound_updates WHERE bot_id = $1 AND update_id = $2',
        [seeded.botId, seeded.updateId]
      );
      assert.equal(state.rows[0].state, 'failed');
      assert.equal(state.rows[0].attempts, 1);
      assert.equal(state.rows[0].last_error, 'Telegram update handling failed');
    });

    for (const invalidField of ['token_ciphertext', 'token_iv', 'token_auth_tag']) {
      for (const invalidValue of [null, '', '   ', '\t', '\n', '\r']) {
        const invalidLabel = invalidValue === null ? 'NULL' : JSON.stringify(invalidValue);
        await t.test('refuses claim when ' + invalidField + ' is ' + invalidLabel, async () => {
        const seeded = await seedUpdate(invalidField, invalidValue);
        let decryptCalls = 0;
        let botFactoryCalls = 0;
        const handler = createTelegramUpdateHandler({
          pool,
          decryptToken() { decryptCalls += 1; return 'must-not-run'; },
          botFactory() {
            botFactoryCalls += 1;
            return { async init() {}, async handleUpdate() {} };
          }
        });

        await assert.rejects(
          handler({
            id: seeded.jobId,
            locked_by: seeded.workerId,
            payload: { botId: seeded.botId, updateId: seeded.updateId }
          }, { workerId: seeded.workerId }),
          /unavailable/
        );

        assert.equal(decryptCalls, 0);
        assert.equal(botFactoryCalls, 0);
        const state = await pool.query(
          'SELECT state, attempts FROM bot_inbound_updates WHERE bot_id = $1 AND update_id = $2',
          [seeded.botId, seeded.updateId]
        );
        assert.equal(state.rows[0].state, 'queued');
        assert.equal(state.rows[0].attempts, 0);
        });
      }
    }

    const authorizationFailures = [
      {
        name: 'rejects a release with no deployment authorization',
        async mutate(seeded) {
          await pool.query(
            'DELETE FROM project_deployment_authorizations WHERE release_id = $1',
            [seeded.projectId]
          );
        }
      },
      {
        name: 'rejects a release whose deployment authorization is revoked',
        async mutate(seeded) {
          await pool.query(
            "UPDATE project_deployment_authorizations SET status = 'revoked' WHERE release_id = $1",
            [seeded.projectId]
          );
        }
      },
      {
        name: 'rejects a bot when project ownership does not match the bot client',
        async mutate(seeded) {
          await pool.query(
            'UPDATE client_projects SET client_id = client_id + 1000 WHERE id = $1',
            [seeded.projectId]
          );
        }
      },
      {
        name: 'rejects a release tied to an older approved specification',
        async mutate(seeded) {
          await pool.query(
            "INSERT INTO project_specs (project_id, version, status) VALUES ($1, 2, 'approved')",
            [seeded.projectId]
          );
        }
      },
      {
        name: 'rejects a release candidate that is no longer approved',
        async mutate(seeded) {
          await pool.query(
            "UPDATE project_release_candidates SET status = 'rejected' WHERE id = $1",
            [seeded.projectId]
          );
        }
      },
      {
        name: 'rejects a release candidate for a different specification version',
        async mutate(seeded) {
          await pool.query(
            'UPDATE project_release_candidates SET spec_version = 0 WHERE id = $1',
            [seeded.projectId]
          );
        }
      },
      {
        name: 'rejects a project that is no longer spec-approved',
        async mutate(seeded) {
          await pool.query(
            "UPDATE client_projects SET status = 'cancelled' WHERE id = $1",
            [seeded.projectId]
          );
        }
      }
    ];

    for (const scenario of authorizationFailures) {
      await t.test(scenario.name, async () => {
        const seeded = await seedUpdate();
        await scenario.mutate(seeded);
        let decryptCalls = 0;
        let botFactoryCalls = 0;
        const handler = createTelegramUpdateHandler({
          pool,
          decryptToken() {
            decryptCalls += 1;
            return 'must-not-be-used';
          },
          botFactory() {
            botFactoryCalls += 1;
            return { async init() {}, async handleUpdate() {} };
          }
        });

        await assert.rejects(
          handler({
            id: seeded.jobId,
            locked_by: seeded.workerId,
            payload: { botId: seeded.botId, updateId: seeded.updateId }
          }, { workerId: seeded.workerId }),
          /unavailable/
        );

        assert.equal(decryptCalls, 0, 'unauthorized updates must not decrypt bot tokens');
        assert.equal(botFactoryCalls, 0, 'unauthorized updates must not initialize customer bots');
        const state = await pool.query(
          'SELECT state, attempts FROM bot_inbound_updates WHERE bot_id = $1 AND update_id = $2',
          [seeded.botId, seeded.updateId]
        );
        assert.equal(state.rows[0].state, 'queued');
        assert.equal(state.rows[0].attempts, 0);
      });
    }
  } finally {
    try {
      if (pool) await pool.end();
    } finally {
      try {
        if (schemaCreated) await adminPool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      } finally {
        await adminPool.end();
      }
    }
  }
});
