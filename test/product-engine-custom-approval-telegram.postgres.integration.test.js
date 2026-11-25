'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('real Telegram custom approval callback atomically approves specification and queues ANALYST on PostgreSQL', {
  skip: !process.env.DATABASE_URL && 'DATABASE_URL is required for disposable PostgreSQL integration'
}, async () => {
  const { pool } = require('../db');
  const { initProjectDatabase } = require('../project-db');
  const { createProductEngineRecords } = require('../product-engine-records');
  const { createCustomWorkflow } = require('../product-engine-workflows/custom');
  const { createProductEngineTelegramRuntime } = require('../product-engine-telegram-runtime');
  const { createProductEngineCustomApprovalTelegram } = require('../product-engine-custom-approval-telegram');
  const { createProjectAnalysisWorker } = require('../project-ai-worker');

  pool.options.ssl = false;
  await initProjectDatabase();

  const timestampColumns = await pool.query(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'project_ai_jobs'
      AND column_name IN ('created_at', 'started_at', 'completed_at', 'retry_cycle', 'error')
  `);
  assert.deepEqual(
    timestampColumns.rows.map(row => row.column_name).sort(),
    ['completed_at', 'created_at', 'error', 'retry_cycle', 'started_at'],
    'project AI bootstrap must upgrade legacy job tables with creation, lease, completion, and retry-cycle columns'
  );
  const attemptRetryCycle = await pool.query(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'project_ai_job_attempts'
      AND column_name = 'retry_cycle'
  `);
  assert.equal(attemptRetryCycle.rowCount, 1, 'legacy AI attempt tables must be upgraded with retry-cycle state');

  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const telegramUserId = String(720000000000 + Math.floor(Math.random() * 70000000000));
  let clientId;
  let projectId;

  try {
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [telegramUserId, 'Telegram custom approval integration']
    );
    clientId = String(client.rows[0].id);
    const project = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'custom', 'collecting_requirements') RETURNING id`,
      [clientId, 'Telegram custom approval ' + suffix]
    );
    projectId = String(project.rows[0].id);

    const context = {
      tenant: { clientId, telegramUserId },
      project: { id: projectId },
      actor: { telegramUserId }
    };
    const records = createProductEngineRecords({ pool });
    const intake = createCustomWorkflow({
      records, pool,
      authorizeOwner: async input => input.actorTelegramUserId === telegramUserId
    });
    const submitted = await intake.handle({
      action: 'submit_requirements',
      context,
      payload: {
        idempotencyKey: 'tg-custom-' + suffix,
        requirements: {
          title: 'Telegram approval journey',
          productType: 'Telegram customer bot',
          audience: 'Integration test users',
          features: ['Collect customer requirements', 'Queue ANALYST'],
          constraints: 'No external providers',
          references: ['https://example.com/approval']
        }
      }
    });
    const specification = await intake.handle({
      action: 'submit_specification',
      context,
      payload: { requestId: String(submitted.request.id) }
    });
    assert.equal(specification.status, 'spec_submitted');

    const runtime = createProductEngineTelegramRuntime({ pool, adminId: telegramUserId });
    const commands = new Map();
    const callbacks = [];
    const bot = {
      command(name, handler) { commands.set(name, handler); return this; },
      callbackQuery(pattern, handler) { callbacks.push({ pattern, handler }); return this; }
    };
    const replies = [];
    const approvalTelegram = createProductEngineCustomApprovalTelegram({
      pool,
      dispatcher: runtime.privileged,
      isAdmin: ctx => ctx.chat?.type === 'private' && String(ctx.chat.id) === String(ctx.from?.id) &&
        String(ctx.from?.id) === telegramUserId,
      logger: { error() {} }
    });
    approvalTelegram.register(bot);

    assert.equal(typeof commands.get('custom-pending'), 'function');
    assert.equal(typeof commands.get('custom-approve'), 'function');
    const callback = callbacks.find(item => item.pattern.test('custom:approve:' + projectId + ':' + submitted.request.id));
    assert.ok(callback, 'Telegram approval callback must be registered');

    const unauthorizedReplies = [];
    await callback.handler({
      match: ['custom:approve:' + projectId + ':' + submitted.request.id, projectId, String(submitted.request.id)],
      from: { id: Number(telegramUserId) + 1 },
      chat: { id: Number(telegramUserId) + 1, type: 'private' },
      async answerCallbackQuery(input) { unauthorizedReplies.push(input); },
      async reply(message) { unauthorizedReplies.push(message); }
    });
    assert.equal(unauthorizedReplies[0]?.text, 'غير مصرح لك.');

    await callback.handler({
      match: ['custom:approve:' + projectId + ':' + submitted.request.id, projectId, String(submitted.request.id)],
      from: { id: Number(telegramUserId) },
      chat: { id: Number(telegramUserId), type: 'private' },
      async answerCallbackQuery() {},
      async reply(message) { replies.push(message); }
    });

    const projectState = await pool.query(
      'SELECT status FROM client_projects WHERE id = $1 AND client_id = $2',
      [projectId, clientId]
    );
    assert.equal(projectState.rows[0].status, 'spec_approved');

    const canonical = await pool.query(
      `SELECT version, status, spec FROM project_specs WHERE project_id = $1`,
      [projectId]
    );
    assert.equal(canonical.rowCount, 1);
    assert.equal(canonical.rows[0].status, 'approved');
    assert.equal(canonical.rows[0].spec.customApproval.requestId, String(submitted.request.id));
    assert.equal(canonical.rows[0].spec.customApproval.digest, specification.result.specificationSha256);

    const jobs = await pool.query(
      `SELECT id, status, job_type, spec_version FROM project_ai_jobs
       WHERE project_id = $1 AND job_type = 'analysis'`,
      [projectId]
    );
    assert.equal(jobs.rowCount, 1);
    assert.equal(jobs.rows[0].status, 'queued');
    assert.equal(Number(jobs.rows[0].spec_version), Number(canonical.rows[0].version));
    assert.match(replies.at(-1), /تم اعتماد المواصفات/);
    assert.match(replies.at(-1), new RegExp(String(jobs.rows[0].id)));

    // Continue the same approved Telegram journey through the durable ANALYST worker.
    // The model is deterministic here; PostgreSQL claim, lease, attempt and result writes are real.
    const analysisNotices = [];
    const analystWorker = createProjectAnalysisWorker({
      pool,
      analyze: async ({ project: approvedProject }) => {
        assert.equal(String(approvedProject.project_id), projectId);
        assert.equal(Number(approvedProject.spec_version), Number(canonical.rows[0].version));
        assert.equal(approvedProject.spec.customApproval.requestId, String(submitted.request.id));
        return {
          readiness: 'ready_for_design',
          text: 'Custom project analysis accepted',
          structured: {
            summary: 'Validated custom project',
            confirmedRequirements: [{ sourceField: 'description', statement: 'Build a Telegram customer bot' }],
            acceptanceTests: [{ scenario: 'Customer submits requirements', expected: 'Request is stored' }]
          }
        };
      },
      logger: { info() {}, error(error) { throw error instanceof Error ? error : new Error(String(error)); } },
      notifyAdmin: async (...args) => analysisNotices.push(args)
    });
    assert.equal(await analystWorker.processOne(), true, 'the queued ANALYST job must be consumed');

    const completedJob = await pool.query(
      `SELECT status, analysis, spec_version FROM project_ai_jobs
       WHERE id = $1 AND project_id = $2`,
      [jobs.rows[0].id, projectId]
    );
    assert.equal(completedJob.rowCount, 1);
    assert.equal(completedJob.rows[0].status, 'completed');
    assert.equal(Number(completedJob.rows[0].spec_version), Number(canonical.rows[0].version));
    assert.equal(completedJob.rows[0].analysis.readiness, 'ready_for_design');
    assert.equal(completedJob.rows[0].analysis.text, 'Custom project analysis accepted');

    const attempts = await pool.query(
      `SELECT status, result FROM project_ai_job_attempts
       WHERE job_id = $1 ORDER BY attempt_no`,
      [jobs.rows[0].id]
    );
    assert.equal(attempts.rowCount, 1);
    assert.equal(attempts.rows[0].status, 'completed');
    assert.equal(attempts.rows[0].result.readiness, 'ready_for_design');
    assert.equal(analysisNotices.length, 1);
    assert.match(analysisNotices[0][1], /اكتمل تحليل المشروع/);
    assert.equal(
      analysisNotices[0][2].reply_markup.inline_keyboard[0][0].callback_data,
      'project:design:' + projectId
    );
  } finally {
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    await pool.end();
  }
});
