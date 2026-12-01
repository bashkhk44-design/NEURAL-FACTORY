'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createProjectAnalysisWorker } = require('../project-ai-worker');
const {
  createApprovedOrchestrationPlan,
  createOrchestrationSpecFingerprint
} = require('../approved-orchestration-plan');

const databaseUrl = process.env.DATABASE_URL;

test('customer-approved central plan is persisted and consumed by the durable AI worker', {
  skip: !databaseUrl && 'DATABASE_URL is required for disposable PostgreSQL integration'
}, async () => {
  const adminPool = new Pool({ connectionString: databaseUrl, max: 1 });
  const schema = 'orchestrator_worker_' + process.pid + '_' + Date.now();
  let isolatedPool;
  let sharedPool;
  let originalConnect;
  let originalQuery;

  try {
    await adminPool.query('CREATE SCHEMA ' + schema);
    isolatedPool = new Pool({
      connectionString: databaseUrl,
      options: '-c search_path=' + schema,
      max: 4
    });

    // Reuse the real project approval repository against this disposable schema.
    const db = require('../db');
    const projectDb = require('../project-db');
    sharedPool = db.pool;
    originalConnect = sharedPool.connect;
    originalQuery = sharedPool.query;
    sharedPool.connect = isolatedPool.connect.bind(isolatedPool);
    sharedPool.query = isolatedPool.query.bind(isolatedPool);

    await isolatedPool.query(`
      CREATE TABLE clients (
        id BIGSERIAL PRIMARY KEY,
        telegram_user_id BIGINT NOT NULL UNIQUE,
        telegram_username TEXT,
        first_name TEXT
      );
      CREATE TABLE client_projects (
        id BIGSERIAL PRIMARY KEY,
        client_id BIGINT NOT NULL REFERENCES clients(id),
        name TEXT NOT NULL,
        business_type TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE project_specs (
        id BIGSERIAL PRIMARY KEY,
        project_id BIGINT NOT NULL REFERENCES client_projects(id),
        version INTEGER NOT NULL,
        status TEXT NOT NULL,
        spec JSONB NOT NULL,
        approved_at TIMESTAMPTZ,
        UNIQUE (project_id, version)
      );
      CREATE TABLE project_events (
        id BIGSERIAL PRIMARY KEY,
        project_id BIGINT NOT NULL REFERENCES client_projects(id),
        event_type TEXT NOT NULL,
        details JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE client_intake_sessions (
        telegram_user_id BIGINT PRIMARY KEY,
        project_id BIGINT NOT NULL REFERENCES client_projects(id),
        step TEXT NOT NULL,
        data JSONB NOT NULL DEFAULT '{}'::jsonb
      );
      CREATE TABLE project_ai_jobs (
        id BIGSERIAL PRIMARY KEY,
        project_id BIGINT NOT NULL REFERENCES client_projects(id),
        spec_version INTEGER NOT NULL,
        job_type TEXT NOT NULL,
        retry_cycle INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'queued',
        requested_by_admin TEXT NOT NULL,
        analysis JSONB,
        error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        started_at TIMESTAMPTZ,
        completed_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (project_id, spec_version, job_type)
      );
      CREATE TABLE project_ai_job_attempts (
        id BIGSERIAL PRIMARY KEY,
        job_id BIGINT NOT NULL REFERENCES project_ai_jobs(id) ON DELETE CASCADE,
        attempt_no INTEGER NOT NULL,
        retry_cycle INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'running',
        result JSONB,
        error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_at TIMESTAMPTZ,
        UNIQUE (job_id, attempt_no)
      );
    `);

    const customerTelegramId = String(880000000 + Math.floor(Math.random() * 10000000));
    const client = await isolatedPool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [customerTelegramId, 'Orchestrator integration']
    );
    const project = await isolatedPool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, $3, 'collecting_requirements') RETURNING id`,
      [client.rows[0].id, 'Approved orchestrator project', 'store']
    );
    const projectId = Number(project.rows[0].id);

    const draftSpec = {
      projectName: 'Approved orchestrator project',
      businessType: 'store',
      description: 'A Telegram store with a custom reporting feature',
      orchestrationAnalysis: {
        summary: 'Telegram store with custom reporting',
        requestedCapabilityKeys: [],
        missingRequirements: [],
        requiresCustomBuild: true
      }
    };
    const plan = createApprovedOrchestrationPlan(draftSpec);
    assert.ok(plan, 'central orchestration plan must be created');
    assert.equal(plan.mode, 'dry_run');
    assert.equal(plan.approvalState, 'customer_approved');
    assert.equal(plan.dispatchAllowed, false);
    assert.deepEqual(plan.sideEffects, []);
    assert.equal(plan.sourceFingerprint, createOrchestrationSpecFingerprint(draftSpec));
    assert.ok(['existing_custom_project_pipeline', 'ready_product_capabilities'].includes(plan.route));

    const customerApprovedSpec = { ...draftSpec, orchestrationPlan: plan };
    const approval = await projectDb.approveProjectSpec({
      telegramUserId: customerTelegramId,
      projectId,
      spec: customerApprovedSpec
    });
    assert.equal(Number(approval.version), 1);
    assert.equal(approval.status, 'approved');

    const persisted = await isolatedPool.query(
      'SELECT spec FROM project_specs WHERE project_id = $1 AND version = 1 AND status = $2',
      [projectId, 'approved']
    );
    assert.deepEqual(persisted.rows[0].spec.orchestrationPlan, plan);
    assert.equal(
      persisted.rows[0].spec.orchestrationPlan.sourceFingerprint,
      createOrchestrationSpecFingerprint(persisted.rows[0].spec)
    );

    // Run the durable ANALYST stage with an injected deterministic implementation.
    await isolatedPool.query(
      `INSERT INTO project_ai_jobs
        (project_id, spec_version, job_type, status, requested_by_admin)
       VALUES ($1, 1, 'analysis', 'queued', '7001')`,
      [projectId]
    );
    const analysisWorker = createProjectAnalysisWorker({
      pool: isolatedPool,
      analyze: async ({ project: approvedProject }) => ({
        readiness: 'ready_for_design',
        text: 'Deterministic integration analysis',
        orchestrationPlan: approvedProject.spec.orchestrationPlan
      }),
      logger: { info() {}, error(error) { throw error instanceof Error ? error : new Error(String(error)); } },
      notifyAdmin: async () => {}
    });
    assert.equal(await analysisWorker.processOne(), true);

    const savedAnalysis = await isolatedPool.query(
      `SELECT analysis, status FROM project_ai_jobs
       WHERE project_id = $1 AND spec_version = 1 AND job_type = 'analysis'`,
      [projectId]
    );
    assert.equal(savedAnalysis.rows[0].status, 'completed');
    assert.deepEqual(savedAnalysis.rows[0].analysis.orchestrationPlan, plan);

    // The DESIGNER job reads the approved spec and the persisted ANALYST result
    // through the same PostgreSQL schema. No provider or external side effect runs.
    await isolatedPool.query(
      `INSERT INTO project_ai_jobs
        (project_id, spec_version, job_type, status, requested_by_admin)
       VALUES ($1, 1, 'design', 'queued', '7001')`,
      [projectId]
    );
    let designCalls = 0;
    const designNotices = [];
    const designWorker = createProjectAnalysisWorker({
      pool: isolatedPool,
      design: async ({ project: approvedProject, analysis }) => {
        designCalls += 1;
        assert.deepEqual(approvedProject.spec.orchestrationPlan, plan);
        assert.deepEqual(analysis.orchestrationPlan, plan);
        assert.equal(analysis.readiness, 'ready_for_design');
        return { text: 'Dry-run design accepted', model: 'injected-test-model' };
      },
      logger: { info() {}, error(error) { throw error instanceof Error ? error : new Error(String(error)); } },
      notifyAdmin: async (...args) => designNotices.push(args)
    });
    assert.equal(await designWorker.processOne(), true);
    assert.equal(designCalls, 1);
    assert.equal(designNotices.length, 1);

    const designState = await isolatedPool.query(
      `SELECT j.status, j.analysis, a.status AS attempt_status
       FROM project_ai_jobs j
       JOIN project_ai_job_attempts a ON a.job_id = j.id
       WHERE j.project_id = $1 AND j.spec_version = 1 AND j.job_type = 'design'`,
      [projectId]
    );
    assert.equal(designState.rows[0].status, 'completed');
    assert.equal(designState.rows[0].attempt_status, 'completed');
    assert.equal(designState.rows[0].analysis.text, 'Dry-run design accepted');
    assert.equal(plan.dispatchAllowed, false);
    assert.deepEqual(plan.sideEffects, []);
  } finally {
    if (sharedPool && originalConnect) sharedPool.connect = originalConnect;
    if (sharedPool && originalQuery) sharedPool.query = originalQuery;
    if (isolatedPool) await isolatedPool.end();
    await adminPool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await adminPool.end();
  }
});
