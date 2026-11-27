'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createCustomerBotWorker } = require('../customer-bot-worker');

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(databaseUrl && process.env.DATABASE_SSL === 'disable');

let projectSchemaPromise = null;

async function ensureProjectSchema(pool) {
  if (!projectSchemaPromise) {
    projectSchemaPromise = (async () => {
      await pool.query(`
        ALTER TABLE client_projects
        ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'spec_approved'
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS project_specs (
          id BIGSERIAL PRIMARY KEY,
          project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
          version INTEGER NOT NULL,
          spec JSONB NOT NULL DEFAULT '{}'::jsonb,
          status TEXT NOT NULL DEFAULT 'draft',
          approved_at TIMESTAMPTZ,
          UNIQUE (project_id, version)
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS project_ai_jobs (
          id BIGSERIAL PRIMARY KEY,
          project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
          spec_version INTEGER NOT NULL,
          job_type TEXT NOT NULL,
          status TEXT NOT NULL,
          requested_by_admin TEXT NOT NULL,
          analysis JSONB
        )
      `);
      const { pool: sharedPool } = require('../db');
      sharedPool.options.ssl = false;
      const { initProjectReleaseDatabase } = require('../project-release');
      await initProjectReleaseDatabase();
    })();
  }
  return projectSchemaPromise;
}

async function createAuthorizedBotFixture(pool, name, username) {
  await ensureProjectSchema(pool);
  const uniqueTelegramId = String(700000000 + Math.floor(Math.random() * 90000000));
  const client = await pool.query(
    'INSERT INTO clients (telegram_user_id) VALUES ($1) RETURNING id',
    [uniqueTelegramId]
  );
  const clientId = client.rows[0].id;
  let projectId;
  try {
    const project = await pool.query(
      "INSERT INTO client_projects (client_id, status) VALUES ($1, 'spec_approved') RETURNING id",
      [clientId]
    );
    projectId = project.rows[0].id;
    await pool.query(
      "INSERT INTO project_specs (project_id, version, spec, status, approved_at) VALUES ($1, 1, '{}'::jsonb, 'approved', NOW())",
      [projectId]
    );
    const job = await pool.query(
      "INSERT INTO project_ai_jobs (project_id, spec_version, job_type, status, requested_by_admin) VALUES ($1, 1, 'design', 'completed', '10001') RETURNING id",
      [projectId]
    );
    const release = await pool.query(
      `INSERT INTO project_release_candidates
        (project_id, release_version, spec_version, design_job_id, created_by, artifact,
         artifact_sha256, artifact_bytes, status, customer_telegram_id)
       VALUES ($1, 1, 1, $2, '10001', '{}'::jsonb, $3, 2, 'approved', $4)
       RETURNING id`,
      [projectId, job.rows[0].id, 'a'.repeat(64), uniqueTelegramId]
    );
    await pool.query(
      "INSERT INTO project_deployment_authorizations (release_id, authorized_by, status, authorization_sha256) VALUES ($1, '10001', 'authorized', $2)",
      [release.rows[0].id, 'b'.repeat(64)]
    );
    const bot = await pool.query(
      `INSERT INTO telegram_bots
        (name, username, active, token_ciphertext, token_iv, token_auth_tag, project_id, client_id)
       VALUES ($1, $2, TRUE, 'test-ciphertext', 'test-iv', 'test-auth-tag', $3, $4)
       RETURNING id`,
      [name, username, projectId, clientId]
    );
    return { botId: bot.rows[0].id, clientId, projectId };
  } catch (error) {
    if (projectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    throw error;
  }
}

async function cleanupAuthorizedBotFixture(pool, fixture) {
  if (!fixture) return;
  await pool.query('DELETE FROM bot_runtime_status WHERE bot_id = $1', [fixture.botId]);
  await pool.query('DELETE FROM telegram_bots WHERE id = $1', [fixture.botId]);
  if (fixture.projectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [fixture.projectId]);
  if (fixture.clientId) await pool.query('DELETE FROM clients WHERE id = $1', [fixture.clientId]);
}


test('worker consumes a manager start command through the durable command table', { skip: !enabled }, async () => {
  const pool = new Pool({ connectionString: databaseUrl, ssl: false, max: 2 });
  const workerId = 'manager-control-integration';
  let botId;
  let fixture;
  let started = 0;
  try {
    fixture = await createAuthorizedBotFixture(pool, 'control fixture', 'control_fixture_bot');
    botId = fixture.botId;
    await pool.query(`
      INSERT INTO bot_runtime_commands (bot_id, action, status, requested_by)
      VALUES ($1, 'start', 'queued', 'integration-test')
    `, [botId]);

    const runtime = {
      getRuntimeSnapshot: () => [],
      async startClaimedBot(id) { assert.equal(String(id), String(botId)); started += 1; },
      async stopBotById() {},
      async stopBotByLease() {},
      async stopBotRuntime() {}
    };
    const worker = createCustomerBotWorker({
      pool, runtime, workerId, capacity: 2, leaseSeconds: 90,
      pollIntervalMs: 500, logger: { log() {}, error() {} }
    });

    assert.equal(await worker.runOnce(), true);
    assert.equal(started, 1);
    const result = await pool.query(
      'SELECT status FROM bot_runtime_commands WHERE bot_id = $1',
      [botId]
    );
    assert.equal(result.rows[0].status, 'completed');
    const status = await pool.query(
      'SELECT worker_id, status FROM bot_runtime_status WHERE bot_id = $1',
      [botId]
    );
    assert.equal(status.rows[0].worker_id, workerId);
    assert.equal(status.rows[0].status, 'starting');
  } finally {
    await cleanupAuthorizedBotFixture(pool, fixture);
    await pool.end();
  }
});

test('worker reclaims a manager command abandoned by a crashed worker', { skip: !enabled }, async () => {
  const pool = new Pool({ connectionString: databaseUrl, ssl: false, max: 2 });
  const workerId = 'manager-command-recovery';
  let botId;
  let fixture;
  let started = 0;
  try {
    fixture = await createAuthorizedBotFixture(pool, 'recovery fixture', 'recovery_fixture_bot');
    botId = fixture.botId;
    await pool.query(`
      INSERT INTO bot_runtime_commands
        (bot_id, action, status, requested_by, claimed_by, claimed_at)
      VALUES ($1, 'start', 'processing', 'integration-test', 'dead-worker', NOW() - INTERVAL '3 minutes')
    `, [botId]);
    const runtime = {
      getRuntimeSnapshot: () => [],
      async startClaimedBot(id) { assert.equal(String(id), String(botId)); started += 1; },
      async stopBotById() {},
      async stopBotByLease() {},
      async stopBotRuntime() {}
    };
    const worker = createCustomerBotWorker({
      pool, runtime, workerId, capacity: 2, leaseSeconds: 30,
      pollIntervalMs: 500, logger: { log() {}, error() {} }
    });
    assert.equal(await worker.runOnce(), true);
    assert.equal(started, 1);
    const result = await pool.query(
      'SELECT status, claimed_by, attempts FROM bot_runtime_commands WHERE bot_id = $1',
      [botId]
    );
    assert.equal(result.rows[0].status, 'completed');
    assert.equal(result.rows[0].claimed_by, workerId);
    assert.equal(Number(result.rows[0].attempts), 1);
  } finally {
    await cleanupAuthorizedBotFixture(pool, fixture);
    await pool.end();
  }
});


test('worker marks a queued automatic remediation attempt succeeded after restart', { skip: !enabled }, async () => {
  const pool = new Pool({ connectionString: databaseUrl, ssl: false, max: 3 });
  let botId;
  let fixture;
  try {
    fixture = await createAuthorizedBotFixture(pool, 'auto remediation success fixture', 'auto_remediation_success_bot');
    botId = fixture.botId;
    const attempt = await pool.query(`
      INSERT INTO bot_auto_remediation_attempts (bot_id, status, reason)
      VALUES ($1, 'queued', 'stale_heartbeat') RETURNING id
    `, [botId]);
    await pool.query(`
      INSERT INTO bot_runtime_commands
        (bot_id, action, status, requested_by, auto_remediation_attempt_id)
      VALUES ($1, 'restart', 'queued', 'auto-remediation', $2)
    `, [botId, attempt.rows[0].id]);

    const runtime = {
      getRuntimeSnapshot: () => [],
      async startClaimedBot(id) {
        assert.equal(String(id), String(botId));
        await pool.query("UPDATE bot_runtime_status SET status = 'running', last_heartbeat_at = NOW() WHERE bot_id = $1", [botId]);
      },
      async stopBotById() {},
      async stopBotByLease() {},
      async stopBotRuntime() {}
    };
    const worker = createCustomerBotWorker({
      pool, runtime, workerId: 'auto-remediation-success-worker',
      capacity: 2, leaseSeconds: 90, pollIntervalMs: 500,
      logger: { log() {}, error() {} }
    });
    assert.equal(await worker.runOnce(), true);
    const result = await pool.query(
      'SELECT status, finished_at FROM bot_auto_remediation_attempts WHERE id = $1',
      [attempt.rows[0].id]
    );
    assert.equal(result.rows[0].status, 'succeeded');
    assert.ok(result.rows[0].finished_at);
  } finally {
    await cleanupAuthorizedBotFixture(pool, fixture);
    await pool.end();
  }
});

test('worker marks an automatic remediation attempt failed when restart fails', { skip: !enabled }, async () => {
  const pool = new Pool({ connectionString: databaseUrl, ssl: false, max: 3 });
  let botId;
  let fixture;
  try {
    fixture = await createAuthorizedBotFixture(pool, 'auto remediation failure fixture', 'auto_remediation_failure_bot');
    botId = fixture.botId;
    const attempt = await pool.query(`
      INSERT INTO bot_auto_remediation_attempts (bot_id, status, reason)
      VALUES ($1, 'queued', 'stale_heartbeat') RETURNING id
    `, [botId]);
    await pool.query(`
      INSERT INTO bot_runtime_commands
        (bot_id, action, status, requested_by, auto_remediation_attempt_id)
      VALUES ($1, 'restart', 'queued', 'auto-remediation', $2)
    `, [botId, attempt.rows[0].id]);

    const runtime = {
      getRuntimeSnapshot: () => [],
      async startClaimedBot() { throw new Error('fixture restart failure'); },
      async stopBotById() {},
      async stopBotByLease() {},
      async stopBotRuntime() {}
    };
    const worker = createCustomerBotWorker({
      pool, runtime, workerId: 'auto-remediation-failure-worker',
      capacity: 2, leaseSeconds: 90, pollIntervalMs: 500,
      logger: { log() {}, error() {} }
    });
    assert.equal(await worker.runOnce(), true);
    const result = await pool.query(
      'SELECT status, error_message, finished_at FROM bot_auto_remediation_attempts WHERE id = $1',
      [attempt.rows[0].id]
    );
    assert.equal(result.rows[0].status, 'failed');
    assert.match(result.rows[0].error_message, /fixture restart failure/);
    assert.ok(result.rows[0].finished_at);
  } finally {
    await cleanupAuthorizedBotFixture(pool, fixture);
    await pool.end();
  }
});


test('worker recovers an abandoned automatic remediation after a worker crash', { skip: !enabled }, async () => {
  const pool = new Pool({ connectionString: databaseUrl, ssl: false, max: 3 });
  let botId;
  let fixture;
  try {
    fixture = await createAuthorizedBotFixture(pool, 'auto remediation crash recovery fixture', 'auto_remediation_crash_fixture_bot');
    botId = fixture.botId;
    const attempt = await pool.query(`
      INSERT INTO bot_auto_remediation_attempts
        (bot_id, status, reason, started_at)
      VALUES ($1, 'processing', 'stale_heartbeat', NOW() - INTERVAL '3 minutes')
      RETURNING id
    `, [botId]);
    await pool.query(`
      INSERT INTO bot_runtime_commands
        (bot_id, action, status, requested_by, claimed_by, claimed_at, attempts, auto_remediation_attempt_id)
      VALUES ($1, 'restart', 'processing', 'auto-remediation', 'crashed-worker',
        NOW() - INTERVAL '3 minutes', 1, $2)
    `, [botId, attempt.rows[0].id]);

    const runtime = {
      getRuntimeSnapshot: () => [],
      async startClaimedBot(id) {
        assert.equal(String(id), String(botId));
        await pool.query("UPDATE bot_runtime_status SET status = 'running', last_heartbeat_at = NOW() WHERE bot_id = $1", [botId]);
      },
      async stopBotById() {},
      async stopBotByLease() {},
      async stopBotRuntime() {}
    };
    const worker = createCustomerBotWorker({
      pool, runtime, workerId: 'auto-remediation-recovery-worker',
      capacity: 2, leaseSeconds: 30, pollIntervalMs: 500,
      logger: { log() {}, error() {} }
    });
    assert.equal(await worker.runOnce(), true);

    const result = await pool.query(`
      SELECT a.status AS attempt_status, c.status AS command_status,
             c.claimed_by, c.attempts
      FROM bot_auto_remediation_attempts a
      JOIN bot_runtime_commands c ON c.auto_remediation_attempt_id = a.id
      WHERE a.id = $1
    `, [attempt.rows[0].id]);
    assert.equal(result.rows[0].attempt_status, 'succeeded');
    assert.equal(result.rows[0].command_status, 'completed');
    assert.equal(result.rows[0].claimed_by, 'auto-remediation-recovery-worker');
    assert.equal(Number(result.rows[0].attempts), 2);
  } finally {
    await cleanupAuthorizedBotFixture(pool, fixture);
    await pool.end();
  }
});


test('worker does not mark automatic recovery successful unless bot becomes healthy', { skip: !enabled }, async () => {
  const pool = new Pool({ connectionString: databaseUrl, ssl: false, max: 3 });
  let botId;
  let fixture;
  let stopped = 0;
  try {
    fixture = await createAuthorizedBotFixture(pool, 'auto remediation unhealthy fixture', 'auto_remediation_unhealthy_bot');
    botId = fixture.botId;
    const attempt = await pool.query(`
      INSERT INTO bot_auto_remediation_attempts (bot_id, status, reason)
      VALUES ($1, 'queued', 'stale_heartbeat') RETURNING id
    `, [botId]);
    await pool.query(`
      INSERT INTO bot_runtime_commands
        (bot_id, action, status, requested_by, auto_remediation_attempt_id)
      VALUES ($1, 'restart', 'queued', 'auto-remediation', $2)
    `, [botId, attempt.rows[0].id]);

    const runtime = {
      getRuntimeSnapshot: () => [],
      async startClaimedBot() {},
      async stopBotById() { stopped += 1; },
      async stopBotByLease() { stopped += 1; },
      async stopBotRuntime() {}
    };
    const worker = createCustomerBotWorker({
      pool, runtime, workerId: 'auto-remediation-unhealthy-worker',
      capacity: 2, leaseSeconds: 90, pollIntervalMs: 500,
      botReadyTimeoutMs: 1000, botReadyPollMs: 100,
      logger: { log() {}, error() {} }
    });
    assert.equal(await worker.runOnce(), true);
    const result = await pool.query(
      'SELECT status, error_message, finished_at FROM bot_auto_remediation_attempts WHERE id = $1',
      [attempt.rows[0].id]
    );
    assert.equal(result.rows[0].status, 'failed');
    assert.match(result.rows[0].error_message, /did not reach a healthy running state/);
    assert.ok(result.rows[0].finished_at);
    assert.equal(stopped, 1); // only the lease-authorized stop is allowed
  } finally {
    await cleanupAuthorizedBotFixture(pool, fixture);
    await pool.end();
  }
});


test('worker cannot complete a manager command after its lease ownership changes', { skip: !enabled }, async () => {
  const pool = new Pool({ connectionString: databaseUrl, ssl: false, max: 2 });
  let botId;
  let fixture;
  const workerId = 'stale-command-owner-worker';
  try {
    fixture = await createAuthorizedBotFixture(pool, 'stale command owner fixture', 'stale_command_owner_bot');
    botId = fixture.botId;
    const attempt = await pool.query(`
      INSERT INTO bot_auto_remediation_attempts (bot_id, status, reason)
      VALUES ($1, 'queued', 'stale_heartbeat')
      RETURNING id
    `, [botId]);
    const command = await pool.query(`
      INSERT INTO bot_runtime_commands
        (bot_id, action, status, requested_by, auto_remediation_attempt_id)
      VALUES ($1, 'start', 'queued', 'integration-test', $2)
      RETURNING id
    `, [botId, attempt.rows[0].id]);

    const runtime = {
      getRuntimeSnapshot: () => [],
      async startClaimedBot(id) {
        assert.equal(String(id), String(botId));
        await pool.query(`
          UPDATE bot_runtime_commands
          SET claimed_by = 'replacement-worker', claimed_at = NOW()
          WHERE id = $1 AND status = 'processing'
        `, [command.rows[0].id]);
      },
      async stopBotById() {},
      async stopBotByLease() {},
      async stopBotRuntime() {}
    };
    const worker = createCustomerBotWorker({
      pool, runtime, workerId, capacity: 2, leaseSeconds: 30,
      pollIntervalMs: 500, logger: { log() {}, error() {} }
    });

    assert.equal(await worker.runOnce(), true);
    const result = await pool.query(
      'SELECT status, claimed_by FROM bot_runtime_commands WHERE id = $1',
      [command.rows[0].id]
    );
    assert.equal(result.rows[0].status, 'processing');
    assert.equal(result.rows[0].claimed_by, 'replacement-worker');

    const attemptResult = await pool.query(
      'SELECT status, finished_at FROM bot_auto_remediation_attempts WHERE id = $1',
      [attempt.rows[0].id]
    );
    assert.equal(attemptResult.rows[0].status, 'processing');
    assert.equal(attemptResult.rows[0].finished_at, null);
  } finally {
    await cleanupAuthorizedBotFixture(pool, fixture);
    await pool.end();
  }
});


test('worker does not report stop success when the runtime lease fence rejects the stop', { skip: !enabled }, async () => {
  const pool = new Pool({ connectionString: databaseUrl, ssl: false, max: 2 });
  const workerId = 'manager-stop-fence-rejection';
  let fixture;
  try {
    fixture = await createAuthorizedBotFixture(pool, 'stop fence rejection fixture', 'stop_fence_rejection_bot');
    await pool.query(`
      INSERT INTO bot_runtime_status
        (bot_id, status, worker_id, last_heartbeat_at, lease_generation, updated_at)
      VALUES ($1, 'running', $2, NOW(), 7, NOW())
    `, [fixture.botId, workerId]);
    const command = await pool.query(`
      INSERT INTO bot_runtime_commands (bot_id, action, status, requested_by)
      VALUES ($1, 'stop', 'queued', 'integration-test')
      RETURNING id
    `, [fixture.botId]);

    const runtime = {
      getRuntimeSnapshot: () => [],
      async startClaimedBot() { throw new Error('unexpected start'); },
      async stopBotByLease() {
        return { status: 'running', wasRunning: false, skipped: true, reason: 'local_lease_changed' };
      },
      async stopBotRuntime() {}
    };
    const worker = createCustomerBotWorker({
      pool, runtime, workerId, capacity: 2, leaseSeconds: 90,
      pollIntervalMs: 500, logger: { log() {}, error() {} }
    });

    assert.equal(await worker.runOnce(), true);
    const commandResult = await pool.query(
      'SELECT status, error_message FROM bot_runtime_commands WHERE id = $1',
      [command.rows[0].id]
    );
    assert.equal(commandResult.rows[0].status, 'failed');
    assert.match(commandResult.rows[0].error_message, /lease changed/);

    const runtimeResult = await pool.query(
      'SELECT status, worker_id, lease_generation FROM bot_runtime_status WHERE bot_id = $1',
      [fixture.botId]
    );
    assert.equal(runtimeResult.rows[0].status, 'running');
    assert.equal(runtimeResult.rows[0].worker_id, workerId);
    assert.equal(Number(runtimeResult.rows[0].lease_generation), 7);
  } finally {
    await cleanupAuthorizedBotFixture(pool, fixture);
    await pool.end();
  }
});


test('worker does not complete a stop command while another live worker owns the bot', { skip: !enabled }, async () => {
  const pool = new Pool({ connectionString: databaseUrl, ssl: false, max: 2 });
  const workerId = 'manager-stop-command-worker';
  let fixture;
  try {
    fixture = await createAuthorizedBotFixture(pool, 'remote live owner stop fixture', 'remote_live_owner_stop_bot');
    await pool.query(`
      INSERT INTO bot_runtime_status
        (bot_id, status, worker_id, last_heartbeat_at, lease_generation, updated_at)
      VALUES ($1, 'running', 'actual-bot-owner', NOW(), 12, NOW())
    `, [fixture.botId]);
    const command = await pool.query(`
      INSERT INTO bot_runtime_commands (bot_id, action, status, requested_by)
      VALUES ($1, 'stop', 'queued', 'integration-test')
      RETURNING id
    `, [fixture.botId]);

    const runtime = {
      getRuntimeSnapshot: () => [],
      async startClaimedBot() { throw new Error('unexpected start'); },
      async stopBotByLease() {
        // The command worker has no local runtime state for the remote owner.
        return { status: 'stopped', wasRunning: false };
      },
      async stopBotRuntime() {}
    };
    const worker = createCustomerBotWorker({
      pool, runtime, workerId, capacity: 2, leaseSeconds: 90,
      pollIntervalMs: 500, logger: { log() {}, error() {} }
    });

    assert.equal(await worker.runOnce(), true);
    const commandResult = await pool.query(
      'SELECT status, error_message FROM bot_runtime_commands WHERE id = $1',
      [command.rows[0].id]
    );
    assert.equal(commandResult.rows[0].status, 'failed');
    assert.match(commandResult.rows[0].error_message, /another live worker/);

    const runtimeResult = await pool.query(
      'SELECT status, worker_id, lease_generation FROM bot_runtime_status WHERE bot_id = $1',
      [fixture.botId]
    );
    assert.equal(runtimeResult.rows[0].status, 'running');
    assert.equal(runtimeResult.rows[0].worker_id, 'actual-bot-owner');
    assert.equal(Number(runtimeResult.rows[0].lease_generation), 12);
  } finally {
    await cleanupAuthorizedBotFixture(pool, fixture);
    await pool.end();
  }
});
