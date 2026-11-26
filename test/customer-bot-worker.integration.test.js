'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const databaseUrl = process.env.DATABASE_URL;
function isDisposableCiDatabase() {
  if (process.env.CI !== 'true' || !databaseUrl) return false;
  try {
    const url = new URL(databaseUrl);
    return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && url.pathname === '/neondb';
  } catch {
    return false;
  }
}

const enabled = isDisposableCiDatabase();
if (process.env.CI === 'true' && databaseUrl && !enabled) {
  throw new Error(
    'Refusing customer-bot-worker integration test: CI DATABASE_URL must target the disposable loopback neondb service.'
  );
}

test('PostgreSQL workers claim different bots concurrently', {
  skip: !enabled && 'requires the disposable loopback neondb PostgreSQL service in CI'
}, async () => {
  const { claimNextBot } = require('../customer-bot-worker');
  const { pool } = require('../db');
  pool.options.ssl = process.env.DATABASE_SSL === 'disable' ? false : { rejectUnauthorized: false };
  const ids = [];
  let clientId;
  let projectId;
  try {
    await pool.query(`ALTER TABLE client_projects ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'spec_approved'`);
    await pool.query(`CREATE TABLE IF NOT EXISTS project_specs (
      id BIGSERIAL PRIMARY KEY, project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, spec JSONB NOT NULL DEFAULT '{}'::jsonb, status TEXT NOT NULL DEFAULT 'draft',
      approved_at TIMESTAMPTZ, UNIQUE(project_id, version)
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS project_ai_jobs (
      id BIGSERIAL PRIMARY KEY, project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
      spec_version INTEGER NOT NULL, job_type TEXT NOT NULL, status TEXT NOT NULL,
      requested_by_admin TEXT NOT NULL, analysis JSONB
    )`);
    const { initProjectReleaseDatabase } = require('../project-release');
    await initProjectReleaseDatabase();
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id) VALUES ($1) RETURNING id',
      [String(700000000 + Math.floor(Math.random() * 90000000))]
    );
    clientId = client.rows[0].id;
    const project = await pool.query(
      `INSERT INTO client_projects (client_id, status) VALUES ($1, 'spec_approved') RETURNING id`,
      [clientId]
    );
    projectId = project.rows[0].id;
    await pool.query(
      `INSERT INTO project_specs (project_id, version, status, approved_at) VALUES ($1, 1, 'approved', NOW())`,
      [projectId]
    );
    const job = await pool.query(
      `INSERT INTO project_ai_jobs (project_id, spec_version, job_type, status, requested_by_admin)
       VALUES ($1, 1, 'design', 'completed', '10001') RETURNING id`, [projectId]
    );
    const release = await pool.query(
      `INSERT INTO project_release_candidates
       (project_id, release_version, spec_version, design_job_id, created_by, artifact, artifact_sha256,
        artifact_bytes, status, customer_telegram_id)
       VALUES ($1, 1, 1, $2, '10001', '{}'::jsonb, $3, 2, 'approved', '10001') RETURNING id`,
      [projectId, job.rows[0].id, 'a'.repeat(64)]
    );
    await pool.query(
      `INSERT INTO project_deployment_authorizations
       (release_id, authorized_by, status, authorization_sha256) VALUES ($1, '10001', 'authorized', $2)`,
      [release.rows[0].id, 'b'.repeat(64)]
    );
    const inserted = await pool.query(`
      INSERT INTO telegram_bots (name, username, active, token_ciphertext, token_iv, token_auth_tag, project_id, client_id)
      VALUES
        ('worker concurrency A', 'worker_concurrency_a', TRUE, 'cipher', 'iv', 'tag', $1, $3),
        ('worker concurrency B', 'worker_concurrency_b', TRUE, 'cipher', 'iv', 'tag', $2, $3)
      RETURNING id
    `, [projectId, projectId, clientId]);
    ids.push(...inserted.rows.map(row => String(row.id)));
    const claimed = await Promise.all([
      claimNextBot(pool, 'integration-worker-a', 90),
      claimNextBot(pool, 'integration-worker-b', 90)
    ]);
    assert.equal(new Set(claimed.map(item => item.botId)).size, 2);
    assert.deepEqual(claimed.map(item => item.botId).sort(), [...ids].sort());
    assert.ok(claimed.every(item => Number(item.leaseGeneration) >= 1));
    const statuses = await pool.query(
      'SELECT bot_id, worker_id, status, lease_generation FROM bot_runtime_status WHERE bot_id = ANY($1::bigint[])',
      [ids]
    );
    assert.equal(statuses.rowCount, 2);
    assert.equal(new Set(statuses.rows.map(row => row.worker_id)).size, 2);
    assert.ok(statuses.rows.every(row => Number(row.lease_generation) >= 1));
  } finally {
    if (ids.length) {
      await pool.query('DELETE FROM bot_runtime_status WHERE bot_id = ANY($1::bigint[])', [ids]);
      await pool.query('DELETE FROM telegram_bots WHERE id = ANY($1::bigint[])', [ids]);
    }
    if (projectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    await pool.end();
  }
});
