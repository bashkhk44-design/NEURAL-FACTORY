'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { claimNextBot } = require('../customer-bot-worker');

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
  throw new Error(
    'Refusing polling AES-GCM PostgreSQL integration test: CI DATABASE_URL must target disposable loopback neondb on port 5432.'
  );
}

test('polling claims require complete AES-256-GCM token material on isolated PostgreSQL', {
  skip: !enabled && 'requires the disposable loopback neondb PostgreSQL service in CI'
}, async t => {
  const adminPool = new Pool({ connectionString: databaseUrl, max: 1 });
  const schema = 'polling_token_guard_' + process.pid + '_' + Date.now();
  let pool;

  try {
    await adminPool.query('CREATE SCHEMA ' + schema);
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
        project_id BIGINT NOT NULL,
        client_id BIGINT NOT NULL,
        active BOOLEAN NOT NULL,
        update_transport TEXT NOT NULL,
        token_ciphertext TEXT,
        token_iv TEXT,
        token_auth_tag TEXT
      );
      CREATE TABLE bot_runtime_status (
        bot_id BIGINT PRIMARY KEY,
        status TEXT NOT NULL,
        worker_id TEXT,
        last_heartbeat_at TIMESTAMPTZ,
        lease_generation BIGINT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        last_error_code TEXT,
        last_error_message TEXT
      );
    `);

    let nextId = 1;
    async function seedBot(invalidField = null, invalidValue = null) {
      const id = nextId++;
      const botId = 10000 + id;
      const token = {
        token_ciphertext: 'ciphertext-' + id,
        token_iv: 'iv-' + id,
        token_auth_tag: 'auth-tag-' + id
      };
      if (invalidField) token[invalidField] = invalidValue;

      await pool.query(
        "INSERT INTO client_projects (id, client_id, status) VALUES ($1, $1, 'spec_approved')",
        [id]
      );
      await pool.query(
        "INSERT INTO project_specs (project_id, version, status) VALUES ($1, 1, 'approved')",
        [id]
      );
      await pool.query(
        "INSERT INTO project_release_candidates (id, project_id, spec_version, status) VALUES ($1, $1, 1, 'approved')",
        [id]
      );
      await pool.query(
        "INSERT INTO project_deployment_authorizations (release_id, status) VALUES ($1, 'authorized')",
        [id]
      );
      await pool.query(
        `INSERT INTO telegram_bots
          (id, project_id, client_id, active, update_transport,
           token_ciphertext, token_iv, token_auth_tag)
         VALUES ($1, $2, $2, TRUE, 'polling', $3, $4, $5)`,
        [botId, id, token.token_ciphertext, token.token_iv, token.token_auth_tag]
      );
      return { botId, token };
    }

    await t.test('claims a bot when ciphertext, IV, and authentication tag are all present', async () => {
      const fixture = await seedBot();
      const claim = await claimNextBot(pool, 'polling-token-valid-worker', 90, fixture.botId);

      assert.ok(claim);
      assert.equal(claim.botId, String(fixture.botId));

      const status = await pool.query(
        'SELECT status, worker_id FROM bot_runtime_status WHERE bot_id = $1',
        [fixture.botId]
      );
      assert.equal(status.rowCount, 1);
      assert.equal(status.rows[0].status, 'starting');
      assert.equal(status.rows[0].worker_id, 'polling-token-valid-worker');
    });

    for (const invalidField of ['token_ciphertext', 'token_iv', 'token_auth_tag']) {
      for (const invalidValue of [null, '', '   ', '\t', '\n', '\r']) {
        const label = invalidValue === null ? 'NULL' : JSON.stringify(invalidValue);
        await t.test('does not claim when ' + invalidField + ' is ' + label, async () => {
          const fixture = await seedBot(invalidField, invalidValue);
          const claim = await claimNextBot(
            pool,
            'polling-token-invalid-worker',
            90,
            fixture.botId
          );

          assert.equal(claim, null);
          const status = await pool.query(
            'SELECT bot_id FROM bot_runtime_status WHERE bot_id = $1',
            [fixture.botId]
          );
          assert.equal(status.rowCount, 0);
        });
      }
    }
  } finally {
    if (pool) await pool.end();
    try {
      await adminPool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      await adminPool.end();
    }
  }
});
