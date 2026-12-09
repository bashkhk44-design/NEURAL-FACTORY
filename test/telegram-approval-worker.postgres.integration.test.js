'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { Bot, InlineKeyboard } = require('grammy');
const { createIntakeRuntime } = require('../intake-bot');
const { createProjectAnalysisWorker } = require('../project-ai-worker');
const { createOrchestrationSpecFingerprint } = require('../approved-orchestration-plan');

const databaseUrl = process.env.DATABASE_URL;

test('Telegram approval callback persists the exact reviewed plan for durable ANALYST and DESIGNER workers', {
  skip: !databaseUrl && 'DATABASE_URL is required for disposable PostgreSQL integration'
}, async () => {
  const adminPool = new Pool({ connectionString: databaseUrl, max: 1 });
  const schema = 'telegram_approval_worker_' + process.pid + '_' + Date.now();
  let isolatedPool;
  let sharedPool;
  let originalConnect;
  let originalQuery;
  let webhook;
  let originalAdminTelegramId;
  const apiCalls = [];
  const telegramUserId = '889000001';

  const telegramFetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = new URL(url).pathname.split('/').pop();
    const payload = init.body ? JSON.parse(String(init.body)) : {};
    apiCalls.push({ method, payload });
    let result = true;
    if (method === 'getMe') {
      result = { id: 700000001, is_bot: true, first_name: 'Integration', username: 'integration_bot' };
    } else if (method === 'sendMessage') {
      result = {
        message_id: 9001,
        date: 1700000000,
        chat: { id: Number(telegramUserId), type: 'private' },
        text: payload.text || ''
      };
    }
    return new Response(JSON.stringify({ ok: true, result }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  try {
    await adminPool.query('CREATE SCHEMA ' + schema);
    isolatedPool = new Pool({
      connectionString: databaseUrl,
      options: '-c search_path=' + schema,
      max: 4
    });
    const db = require('../db');
    const projectDb = require('../project-db');
    sharedPool = db.pool;
    originalConnect = sharedPool.connect;
    originalQuery = sharedPool.query;
    sharedPool.connect = isolatedPool.connect.bind(isolatedPool);
    sharedPool.query = isolatedPool.query.bind(isolatedPool);

    await isolatedPool.query([
      'CREATE TABLE clients (id BIGSERIAL PRIMARY KEY, telegram_user_id BIGINT NOT NULL UNIQUE, telegram_username TEXT, first_name TEXT)',
      'CREATE TABLE client_projects (id BIGSERIAL PRIMARY KEY, client_id BIGINT NOT NULL REFERENCES clients(id), name TEXT NOT NULL, business_type TEXT NOT NULL, status TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
      'CREATE TABLE project_specs (id BIGSERIAL PRIMARY KEY, project_id BIGINT NOT NULL REFERENCES client_projects(id), version INTEGER NOT NULL, status TEXT NOT NULL, spec JSONB NOT NULL, approved_at TIMESTAMPTZ, UNIQUE (project_id, version))',
      'CREATE TABLE project_events (id BIGSERIAL PRIMARY KEY, project_id BIGINT NOT NULL REFERENCES client_projects(id), event_type TEXT NOT NULL, details JSONB NOT NULL DEFAULT \'{}\'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
      'CREATE TABLE client_intake_sessions (telegram_user_id BIGINT PRIMARY KEY, project_id BIGINT NOT NULL REFERENCES client_projects(id), step TEXT NOT NULL, data JSONB NOT NULL DEFAULT \'{}\'::jsonb, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
      'CREATE TABLE project_ai_jobs (id BIGSERIAL PRIMARY KEY, project_id BIGINT NOT NULL REFERENCES client_projects(id), spec_version INTEGER NOT NULL, job_type TEXT NOT NULL, retry_cycle INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT \'queued\', requested_by_admin TEXT NOT NULL, analysis JSONB, error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), started_at TIMESTAMPTZ, completed_at TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE (project_id, spec_version, job_type))',
      'CREATE TABLE project_ai_job_attempts (id BIGSERIAL PRIMARY KEY, job_id BIGINT NOT NULL REFERENCES project_ai_jobs(id) ON DELETE CASCADE, attempt_no INTEGER NOT NULL, retry_cycle INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT \'running\', result JSONB, error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), completed_at TIMESTAMPTZ, UNIQUE (job_id, attempt_no))'
    ].join(';\n') + ';');

    const client = await isolatedPool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [telegramUserId, 'Telegram approval integration']
    );
    const project = await isolatedPool.query(
      'INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, $3, $4) RETURNING id',
      [client.rows[0].id, 'Telegram orchestrator project', 'store', 'collecting_requirements']
    );
    const projectId = Number(project.rows[0].id);
    const reviewedData = {
      projectName: 'Telegram orchestrator project',
      businessType: 'store',
      description: 'A Telegram store with product browsing and custom reporting',
      features: 'Browse products and request custom reports',
      orchestrationAnalysis: {
        summary: 'Telegram store with custom reporting',
        requestedCapabilityKeys: ['product.store.browse_products'],
        missingRequirements: [],
        requiresCustomBuild: true
      },
      orchestrationPlan: { sourceFingerprint: 'pending' }
    };
    reviewedData.orchestrationPlan.sourceFingerprint = createOrchestrationSpecFingerprint(reviewedData);
    await isolatedPool.query(
      'INSERT INTO client_intake_sessions (telegram_user_id, project_id, step, data) VALUES ($1, $2, $3, $4::jsonb)',
      [telegramUserId, projectId, 'review', JSON.stringify(reviewedData)]
    );

    originalAdminTelegramId = process.env.TELEGRAM_ADMIN_ID;
    process.env.TELEGRAM_ADMIN_ID = '7001';

    const dependencies = {
      Bot,
      InlineKeyboard,
      pool: db.pool,
      createClientProjectWithSession: async () => null,
      setProjectBusinessType: async () => null,
      updateProjectName: async () => null,
      updateClientProjectStatus: async () => null,
      addConversationMessage: async () => null,
      getIntakeSession: projectDb.getIntakeSession,
      getProjectConversation: async () => [],
      saveIntakeSession: projectDb.saveIntakeSession,
      deleteIntakeSession: projectDb.deleteIntakeSession,
      approveProjectSpec: projectDb.approveProjectSpec,
      processIntakeTurn: async () => null,
      advanceFallbackIntake: () => ({ data: {}, assistantMessage: 'fallback' })
    };
    const runtime = createIntakeRuntime({
      dependencies,
      createBot: token => new Bot(token, { client: { fetch: telegramFetch } })
    });
    webhook = await runtime.createWebhookRuntime({
      token: 'integration-test-token',
      notifyAdmin: async ({ text, extra }) => {
        apiCalls.push({ method: 'sendMessage', payload: { chat_id: '7001', text, extra } });
      }
    });

    // Missing admin notification routing must fail closed and roll back
    // the specification, project status, and queue insert as one transaction.
    delete process.env.TELEGRAM_ADMIN_ID;
    await webhook.handleUpdate({
      update_id: 99000,
      callback_query: {
        id: 'approval-callback-99000',
        from: { id: Number(telegramUserId), is_bot: false, first_name: 'Customer' },
        chat_instance: 'integration-chat-instance',
        message: {
          message_id: 8000,
          date: 1700000000,
          chat: { id: Number(telegramUserId), type: 'private', first_name: 'Customer' },
          text: 'Review project'
        },
        data: 'review:approve'
      }
    });

    const rolledBack = await isolatedPool.query(`
      SELECT p.status,
        (SELECT COUNT(*)::int FROM project_specs s WHERE s.project_id = p.id) AS spec_count,
        (SELECT COUNT(*)::int FROM client_intake_sessions i WHERE i.project_id = p.id) AS session_count,
        (SELECT COUNT(*)::int FROM project_ai_jobs j WHERE j.project_id = p.id) AS job_count
      FROM client_projects p WHERE p.id = $1
    `, [projectId]);
    assert.equal(rolledBack.rows[0].status, 'collecting_requirements');
    assert.equal(rolledBack.rows[0].spec_count, 0);
    assert.equal(rolledBack.rows[0].session_count, 1);
    assert.equal(rolledBack.rows[0].job_count, 0);

    process.env.TELEGRAM_ADMIN_ID = '7001';
    await webhook.handleUpdate({
      update_id: 99001,
      callback_query: {
        id: 'approval-callback-99001',
        from: { id: Number(telegramUserId), is_bot: false, first_name: 'Customer' },
        chat_instance: 'integration-chat-instance',
        message: {
          message_id: 8001,
          date: 1700000000,
          chat: { id: Number(telegramUserId), type: 'private', first_name: 'Customer' },
          text: 'Review project'
        },
        data: 'review:approve'
      }
    });

    assert.ok(apiCalls.some(call => call.method === 'answerCallbackQuery'));
    assert.ok(apiCalls.some(call => call.method === 'sendMessage' &&
      /تم اعتماد مواصفات مشروعك بنجاح/.test(call.payload.text || '')));
    assert.ok(apiCalls.some(call => call.method === 'sendMessage' &&
      String(call.payload.chat_id) === '7001' &&
      /تمت إضافته تلقائياً إلى طابور ANALYST/.test(call.payload.text || '') &&
      /رقم مهمة ANALYST:/.test(call.payload.text || '')));

    const saved = await isolatedPool.query(
      'SELECT p.status, s.spec, e.details, (SELECT COUNT(*)::int FROM client_intake_sessions i WHERE i.project_id = p.id) AS remaining_sessions FROM client_projects p JOIN project_specs s ON s.project_id = p.id JOIN project_events e ON e.project_id = p.id WHERE p.id = $1 AND s.version = 1 AND e.event_type = $2',
      [projectId, 'spec_approved']
    );
    assert.equal(saved.rowCount, 1);
    assert.equal(saved.rows[0].status, 'spec_approved');
    assert.equal(saved.rows[0].remaining_sessions, 0);
    const plan = saved.rows[0].spec.orchestrationPlan;
    assert.equal(plan.mode, 'dry_run');
    assert.equal(plan.approvalState, 'customer_approved');
    assert.equal(plan.dispatchAllowed, false);
    assert.deepEqual(plan.sideEffects, []);
    assert.equal(plan.sourceFingerprint, saved.rows[0].details.orchestrationPlanFingerprint);

    const queuedAnalyst = await isolatedPool.query(
      'SELECT id, project_id, spec_version, job_type, status, requested_by_admin FROM project_ai_jobs WHERE project_id = $1 AND spec_version = 1 AND job_type = $2',
      [projectId, 'analysis']
    );
    assert.equal(queuedAnalyst.rowCount, 1, 'customer approval must atomically enqueue one ANALYST job');
    assert.equal(queuedAnalyst.rows[0].status, 'queued');
    assert.equal(queuedAnalyst.rows[0].requested_by_admin, '7001', 'the configured administrator remains the worker notification recipient');
    assert.equal(String(queuedAnalyst.rows[0].id), saved.rows[0].details.analystJobId);
    const analyst = createProjectAnalysisWorker({
      pool: isolatedPool,
      analyze: async ({ project }) => ({
        readiness: 'ready_for_design',
        text: 'Telegram callback persisted the approved plan',
        orchestrationPlan: project.spec.orchestrationPlan
      }),
      logger: { info() {}, error(error) { throw error instanceof Error ? error : new Error(String(error)); } },
      notifyAdmin: async () => {}
    });
    assert.equal(await analyst.processOne(), true);
    const analystResult = await isolatedPool.query(
      'SELECT analysis, status FROM project_ai_jobs WHERE project_id = $1 AND spec_version = 1 AND job_type = $2',
      [projectId, 'analysis']
    );
    assert.equal(analystResult.rows[0].status, 'completed');
    assert.deepEqual(analystResult.rows[0].analysis.orchestrationPlan, plan);

    await isolatedPool.query(
      'INSERT INTO project_ai_jobs (project_id, spec_version, job_type, status, requested_by_admin) VALUES ($1, 1, $2, $3, $4)',
      [projectId, 'design', 'queued', '7001']
    );
    let designerCalls = 0;
    const designer = createProjectAnalysisWorker({
      pool: isolatedPool,
      design: async ({ project: approvedProject, analysis }) => {
        designerCalls += 1;
        assert.deepEqual(approvedProject.spec.orchestrationPlan, plan);
        assert.deepEqual(analysis.orchestrationPlan, plan);
        assert.equal(analysis.readiness, 'ready_for_design');
        return { text: 'Dry-run design completed', model: 'injected-test-model' };
      },
      logger: { info() {}, error(error) { throw error instanceof Error ? error : new Error(String(error)); } },
      notifyAdmin: async () => {}
    });
    assert.equal(await designer.processOne(), true);
    assert.equal(designerCalls, 1);
    const designerResult = await isolatedPool.query(
      'SELECT j.status, j.analysis, a.status AS attempt_status FROM project_ai_jobs j JOIN project_ai_job_attempts a ON a.job_id = j.id WHERE j.project_id = $1 AND j.spec_version = 1 AND j.job_type = $2',
      [projectId, 'design']
    );
    assert.equal(designerResult.rows[0].status, 'completed');
    assert.equal(designerResult.rows[0].attempt_status, 'completed');
    assert.equal(designerResult.rows[0].analysis.text, 'Dry-run design completed');
    assert.equal(plan.dispatchAllowed, false);
    assert.deepEqual(plan.sideEffects, []);
  } finally {
    if (webhook) await webhook.stop();
    if (typeof originalAdminTelegramId === 'undefined') delete process.env.TELEGRAM_ADMIN_ID;
    else process.env.TELEGRAM_ADMIN_ID = originalAdminTelegramId;
    if (sharedPool && originalConnect) sharedPool.connect = originalConnect;
    if (sharedPool && originalQuery) sharedPool.query = originalQuery;
    if (isolatedPool) await isolatedPool.end();
    await adminPool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await adminPool.end();
  }
});
