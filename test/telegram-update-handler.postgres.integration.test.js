'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('customer Telegram webhook enforces current release authorization on real PostgreSQL', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { createTelegramUpdateHandler } = require('../telegram-update-handler');
  const { initProjectReleaseDatabase } = require('../project-release');
  pool.options.ssl = process.env.DATABASE_SSL === 'disable' ? false : { rejectUnauthorized: false };

  await pool.query(`CREATE TABLE IF NOT EXISTS project_specs (
    id BIGSERIAL PRIMARY KEY,
    project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    spec JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'draft',
    approved_at TIMESTAMPTZ,
    UNIQUE(project_id, version)
  )`);
  await pool.query(`ALTER TABLE telegram_bots
    ADD COLUMN IF NOT EXISTS update_transport TEXT NOT NULL DEFAULT 'polling'`);
  await initProjectReleaseDatabase();

  async function fixture({ authorize = true, latestVersion = 1, encrypted = true }) {
    const suffix = String(Date.now()) + String(Math.floor(Math.random() * 1000000));
    const owner = String(710000000000 + Math.floor(Math.random() * 80000000000));
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id) VALUES ($1) RETURNING id', [owner]
    );
    const clientId = client.rows[0].id;
    let projectId;
    let botId;
    let jobId;
    let queueJobId;
    let inboxId;
    try {
      const project = await pool.query(
        "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'store', 'spec_approved') RETURNING id",
        [clientId, 'Webhook authorization integration ' + suffix]
      );
      projectId = project.rows[0].id;
      await pool.query(
        "INSERT INTO project_specs (project_id, version, status, approved_at) VALUES ($1, 1, 'approved', NOW())",
        [projectId]
      );
      if (latestVersion > 1) {
        await pool.query(
          "INSERT INTO project_specs (project_id, version, status, approved_at) VALUES ($1, $2, 'approved', NOW())",
          [projectId, latestVersion]
        );
      }
      const design = await pool.query(
        "INSERT INTO project_ai_jobs (project_id, spec_version, job_type, status, requested_by_admin) VALUES ($1, 1, 'design', 'completed', $2) RETURNING id",
        [projectId, owner]
      );
      jobId = design.rows[0].id;
      const release = await pool.query(
        `INSERT INTO project_release_candidates
          (project_id, release_version, spec_version, design_job_id, created_by, artifact,
           artifact_sha256, artifact_bytes, status, customer_telegram_id)
         VALUES ($1, 1, 1, $2, $3, '{}'::jsonb, $4, 2, 'approved', $3)
         RETURNING id`,
        [projectId, jobId, owner, 'a'.repeat(64)]
      );
      if (authorize) {
        await pool.query(
          "INSERT INTO project_deployment_authorizations (release_id, authorized_by, status, authorization_sha256) VALUES ($1, $2, 'authorized', $3)",
          [release.rows[0].id, owner, 'b'.repeat(64)]
        );
      }
      const bot = await pool.query(
        `INSERT INTO telegram_bots
          (name, username, active, update_transport, token_ciphertext, token_iv, token_auth_tag, project_id, client_id)
         VALUES ($1, $2, TRUE, 'webhook', $3, $4, $5, $6, $7) RETURNING id`,
        ['Webhook auth bot ' + suffix, 'webhook_auth_' + suffix,
         encrypted ? 'ciphertext' : null, encrypted ? 'iv' : null,
         encrypted ? 'tag' : null, projectId, clientId]
      );
      botId = bot.rows[0].id;
      const inbox = await pool.query(
        "INSERT INTO bot_inbound_updates (bot_id, update_id, payload) VALUES ($1, 1, $2::jsonb) RETURNING id",
        [botId, JSON.stringify({ update_id: 1, message: { text: '/start' } })]
      );
      inboxId = inbox.rows[0].id;
      const queue = await pool.query(
        `INSERT INTO platform_jobs
          (job_type, bot_id, idempotency_key, payload, status, attempts, max_attempts, locked_by, locked_at)
         VALUES ('telegram.update', $1, $2, $3::jsonb, 'processing', 1, 5, 'integration-worker', NOW())
         RETURNING id`,
        [botId, 'telegram.update:' + botId + ':1', JSON.stringify({ botId, updateId: 1 })]
      );
      queueJobId = queue.rows[0].id;
      return { clientId, projectId, botId, queueJobId, inboxId, owner };
    } catch (error) {
      if (queueJobId) await pool.query('DELETE FROM platform_jobs WHERE id = $1', [queueJobId]);
      if (inboxId) await pool.query('DELETE FROM bot_inbound_updates WHERE id = $1', [inboxId]);
      if (botId) await pool.query('DELETE FROM telegram_bots WHERE id = $1', [botId]);
      if (projectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
      await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
      throw error;
    }
  }

  async function cleanup(row) {
    await pool.query('DELETE FROM platform_jobs WHERE id = $1', [row.queueJobId]);
    await pool.query('DELETE FROM bot_inbound_updates WHERE id = $1', [row.inboxId]);
    await pool.query('DELETE FROM telegram_bots WHERE id = $1', [row.botId]);
    await pool.query('DELETE FROM client_projects WHERE id = $1', [row.projectId]);
    await pool.query('DELETE FROM clients WHERE id = $1', [row.clientId]);
  }

  async function dispatch(row) {
    let factoryCalls = 0;
    let decryptCalls = 0;
    const handler = createTelegramUpdateHandler({
      pool,
      decryptToken: () => { decryptCalls += 1; return 'test-token'; },
      botFactory: () => {
        factoryCalls += 1;
        return { async init() {}, async handleUpdate() {} };
      }
    });
    const result = await handler({
      id: row.queueJobId,
      locked_by: 'integration-worker',
      payload: { botId: row.botId, updateId: 1 }
    }, { workerId: 'integration-worker' });
    return { result, factoryCalls, decryptCalls };
  }

  const authorized = await fixture({});
  try {
    const result = await dispatch(authorized);
    assert.deepEqual(result.result, { processed: true, botId: authorized.botId, updateId: 1 });
    assert.equal(result.factoryCalls, 1);
    assert.equal(result.decryptCalls, 1);
    const inbox = await pool.query('SELECT state FROM bot_inbound_updates WHERE id = $1', [authorized.inboxId]);
    assert.equal(inbox.rows[0].state, 'processed');
  } finally {
    await cleanup(authorized);
  }

  for (const scenario of [
    { name: 'missing deployment authorization', options: { authorize: false }, expected: 'unavailable' },
    { name: 'stale release after a newer approved spec', options: { latestVersion: 2 }, expected: 'unavailable' },
    { name: 'missing encrypted token material', options: { encrypted: false }, expected: 'unavailable' }
  ]) {
    const row = await fixture(scenario.options);
    try {
      let factoryCalls = 0;
      let decryptCalls = 0;
      const handler = createTelegramUpdateHandler({
        pool,
        decryptToken: () => { decryptCalls += 1; return 'must-not-decrypt'; },
        botFactory: () => {
          factoryCalls += 1;
          return { async init() {}, async handleUpdate() {} };
        }
      });
      await assert.rejects(
        handler({
          id: row.queueJobId,
          locked_by: 'integration-worker',
          payload: { botId: row.botId, updateId: 1 }
        }, { workerId: 'integration-worker' }),
        /unavailable/,
        scenario.name
      );
      assert.equal(factoryCalls, 0, scenario.name + ' must not initialize a customer bot');
      assert.equal(decryptCalls, 0, scenario.name + ' must not decrypt a customer token');
      const inbox = await pool.query('SELECT state FROM bot_inbound_updates WHERE id = $1', [row.inboxId]);
      assert.equal(inbox.rows[0].state, 'queued', scenario.name + ' must leave the update unclaimed');
    } finally {
      await cleanup(row);
    }
  }
});
