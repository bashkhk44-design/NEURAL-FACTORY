'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('custom owner approval atomically publishes canonical specs and queues one ANALYST job on PostgreSQL', {
  skip: !process.env.DATABASE_URL && 'DATABASE_URL is required for disposable PostgreSQL integration'
}, async () => {
  const { pool } = require('../db');
  const { createProductEngineRecords } = require('../product-engine-records');
  const { createCustomWorkflow } = require('../product-engine-workflows/custom');
  const { initProjectDatabase } = require('../project-db');
  pool.options.ssl = false;
  await initProjectDatabase();
  const records = createProductEngineRecords({ pool });
  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const telegramUserId = String(710000000000 + Math.floor(Math.random() * 80000000000));
  let clientId;
  let projectId;

  async function seedProject(label) {
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [String(BigInt(telegramUserId) + BigInt(label === 'rollback' ? 1 : 0)), 'Custom approval integration']
    );
    const id = client.rows[0].id;
    const project = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'custom', 'collecting_requirements') RETURNING id`,
      [id, 'Custom approval ' + label + ' ' + suffix]
    );
    return { clientId: String(id), projectId: String(project.rows[0].id),
      telegramUserId: String(BigInt(telegramUserId) + BigInt(label === 'rollback' ? 1 : 0)) };
  }

  async function makeSubmittedWorkflow(tenant) {
    const context = {
      tenant: { clientId: tenant.clientId, telegramUserId: tenant.telegramUserId },
      project: { id: tenant.projectId },
      actor: { telegramUserId: tenant.telegramUserId }
    };
    const workflow = createCustomWorkflow({ records, pool, authorizeOwner: async input =>
      input.actorTelegramUserId === tenant.telegramUserId });
    const submitted = await workflow.handle({
      action: 'submit_requirements', context,
      payload: {
        idempotencyKey: 'custom-ci-' + suffix + (tenant.projectId === projectId ? '-ok' : '-rollback'),
        requirements: {
          title: 'Integration custom bot',
          productType: 'Telegram bot',
          audience: 'Disposable PostgreSQL test users',
          features: ['Collect requests', 'Queue analysis'],
          constraints: 'No external provider',
          references: ['https://example.com/brief']
        }
      }
    });
    const specification = await workflow.handle({
      action: 'submit_specification', context,
      payload: { requestId: String(submitted.request.id) }
    });
    return { context, workflow, requestId: String(submitted.request.id), specification };
  }

  try {
    const owner = await seedProject('success');
    clientId = owner.clientId;
    projectId = owner.projectId;
    const success = await makeSubmittedWorkflow(owner);
    const approved = await success.workflow.handle({
      action: 'approve_specification',
      context: { ...success.context, actor: { telegramUserId: owner.telegramUserId } },
      payload: { requestId: success.requestId }
    });
    assert.equal(approved.status, 'spec_approved');
    assert.equal(approved.result.approved, true);
    assert.equal(Number(approved.result.platformSpecVersion), 1);
    assert.ok(approved.result.analystJobId);

    const canonical = await pool.query(
      `SELECT version, status, spec FROM project_specs
       WHERE project_id = $1 AND version = $2`,
      [owner.projectId, approved.result.platformSpecVersion]
    );
    assert.equal(canonical.rowCount, 1);
    assert.equal(canonical.rows[0].status, 'approved');
    assert.equal(canonical.rows[0].spec.customApproval.requestId, success.requestId);
    assert.equal(canonical.rows[0].spec.customApproval.digest, success.specification.result.specificationSha256);

    const job = await pool.query(
      `SELECT id, status, job_type, spec_version FROM project_ai_jobs
       WHERE project_id = $1 AND spec_version = $2 AND job_type = 'analysis'`,
      [owner.projectId, approved.result.platformSpecVersion]
    );
    assert.equal(job.rowCount, 1);
    assert.equal(String(job.rows[0].id), approved.result.analystJobId);
    assert.equal(job.rows[0].status, 'queued');

    const replay = await success.workflow.handle({
      action: 'approve_specification',
      context: { ...success.context, actor: { telegramUserId: owner.telegramUserId } },
      payload: { requestId: success.requestId }
    });
    assert.equal(replay.replayed, true);
    const replayCount = await pool.query(
      `SELECT COUNT(*)::int AS count FROM project_ai_jobs
       WHERE project_id = $1 AND spec_version = $2 AND job_type = 'analysis'`,
      [owner.projectId, approved.result.platformSpecVersion]
    );
    assert.equal(replayCount.rows[0].count, 1);

    const rollbackOwner = await seedProject('rollback');
    const rollback = await makeSubmittedWorkflow(rollbackOwner);
    const failingPool = {
      query: (...args) => pool.query(...args),
      async connect() {
        const client = await pool.connect();
        return {
          query(sql, params) {
            if (/INSERT INTO project_ai_jobs/.test(sql)) {
              throw new Error('Injected ANALYST enqueue failure');
            }
            return client.query(sql, params);
          },
          release: () => client.release()
        };
      }
    };
    const failingWorkflow = createCustomWorkflow({
      records, pool: failingPool,
      authorizeOwner: async input => input.actorTelegramUserId === rollbackOwner.telegramUserId
    });
    await assert.rejects(failingWorkflow.handle({
      action: 'approve_specification',
      context: { ...rollback.context, actor: { telegramUserId: rollbackOwner.telegramUserId } },
      payload: { requestId: rollback.requestId }
    }), /Injected ANALYST enqueue failure/);

    const rolledBack = await pool.query(
      `SELECT p.status,
        (SELECT COUNT(*)::int FROM project_specs s WHERE s.project_id = p.id) AS specs,
        (SELECT COUNT(*)::int FROM project_ai_jobs j WHERE j.project_id = p.id) AS jobs,
        (SELECT r.status FROM product_engine_records r WHERE r.id = $2) AS request_status
       FROM client_projects p WHERE p.id = $1`,
      [rollbackOwner.projectId, rollback.requestId]
    );
    assert.equal(rolledBack.rows[0].status, 'collecting_requirements');
    assert.equal(rolledBack.rows[0].specs, 0);
    assert.equal(rolledBack.rows[0].jobs, 0);
    assert.equal(rolledBack.rows[0].request_status, 'spec_submitted');
  } finally {
    if (clientId) {
      await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
      await pool.query('DELETE FROM clients WHERE telegram_user_id = $1', [String(BigInt(telegramUserId) + 1n)]);
    }
    await pool.end();
  }
});
