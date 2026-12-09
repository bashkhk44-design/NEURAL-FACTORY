'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createOrchestrationSpecFingerprint } = require('../approved-orchestration-plan');

const databaseUrl = process.env.DATABASE_URL;

test('project approval is transactionally bound to the active customer review and exact central plan', {
  skip: !databaseUrl && 'DATABASE_URL is required for disposable PostgreSQL integration'
}, async t => {
  const adminPool = new Pool({ connectionString: databaseUrl, max: 1 });
  const schema = 'customer_approval_guard_' + process.pid + '_' + Date.now();
  let isolatedPool;
  let sharedPool;
  let originalConnect;
  let originalQuery;
  let originalAdminTelegramId;
  let nextTelegramId = 881000000;

  async function createFixture({
    status = 'collecting_requirements',
    step = 'review',
    omitSession = false,
    reviewedData,
    approvedSpec,
    planChanges = {}
  } = {}) {
    const telegramUserId = String(nextTelegramId++);
    const client = await isolatedPool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [telegramUserId, 'Approval boundary test']
    );
    const project = await isolatedPool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [client.rows[0].id, 'Reviewed customer project', 'store', status]
    );
    const projectId = Number(project.rows[0].id);

    const baseSpec = {
      projectName: 'Reviewed customer project',
      businessType: 'store',
      description: 'A Telegram store with product search',
      features: 'Browse products and submit orders',
      orchestrationAnalysis: {
        summary: 'Telegram store',
        requestedCapabilityKeys: ['product.store.browse_products'],
        missingRequirements: [],
        requiresCustomBuild: true
      }
    };
    const fingerprint = createOrchestrationSpecFingerprint(baseSpec);
    const approvedPlan = {
      mode: 'dry_run',
      route: 'existing_custom_project_pipeline',
      approvalState: 'customer_approved',
      requiresCustomerApproval: false,
      dispatchAllowed: false,
      sideEffects: [],
      missingRequirements: [],
      requestedCapabilityKeys: ['product.store.browse_products'],
      readyCapabilities: [],
      blockedCapabilities: [],
      sourceFingerprint: fingerprint,
      ...planChanges
    };
    const finalSpec = approvedSpec || { ...baseSpec, orchestrationPlan: approvedPlan };
    const sessionData = reviewedData || {
      ...baseSpec,
      orchestrationPlan: {
        mode: 'dry_run',
        sourceFingerprint: fingerprint
      }
    };

    if (!omitSession) {
      await isolatedPool.query(
        `INSERT INTO client_intake_sessions
          (telegram_user_id, project_id, step, data)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [telegramUserId, projectId, step, JSON.stringify(sessionData)]
      );
    }

    return { telegramUserId, projectId, baseSpec, fingerprint, approvedPlan, finalSpec };
  }

  async function assertRejectedWithoutPartialApproval(fixture, pattern) {
    await assert.rejects(
      () => require('../project-db').approveProjectSpec({
        telegramUserId: fixture.telegramUserId,
        projectId: fixture.projectId,
        spec: fixture.finalSpec
      }),
      pattern
    );
    const state = await isolatedPool.query(
      `SELECT p.status,
        (SELECT COUNT(*)::int FROM project_specs s WHERE s.project_id = p.id) AS spec_count,
        (SELECT COUNT(*)::int FROM client_intake_sessions i
          WHERE i.project_id = p.id AND i.telegram_user_id = $2) AS session_count
       FROM client_projects p WHERE p.id = $1`,
      [fixture.projectId, fixture.telegramUserId]
    );
    assert.equal(state.rows[0].status, 'collecting_requirements');
    assert.equal(state.rows[0].spec_count, 0);
    assert.equal(state.rows[0].session_count, fixture.sessionExpected === false ? 0 : 1);
  }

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

    await isolatedPool.query(`
      CREATE TABLE clients (
        id BIGSERIAL PRIMARY KEY,
        telegram_user_id BIGINT NOT NULL UNIQUE,
        first_name TEXT
      );
      CREATE TABLE client_projects (
        id BIGSERIAL PRIMARY KEY,
        client_id BIGINT NOT NULL REFERENCES clients(id),
        name TEXT NOT NULL,
        business_type TEXT,
        status TEXT NOT NULL DEFAULT 'collecting_requirements',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE project_specs (
        id BIGSERIAL PRIMARY KEY,
        project_id BIGINT NOT NULL REFERENCES client_projects(id),
        version INTEGER NOT NULL,
        spec JSONB NOT NULL,
        status TEXT NOT NULL,
        approved_at TIMESTAMPTZ,
        UNIQUE (project_id, version)
      );
      CREATE TABLE project_events (
        id BIGSERIAL PRIMARY KEY,
        project_id BIGINT NOT NULL REFERENCES client_projects(id),
        event_type TEXT NOT NULL,
        details JSONB NOT NULL DEFAULT '{}'::jsonb
      );
      CREATE TABLE client_intake_sessions (
        telegram_user_id BIGINT PRIMARY KEY,
        project_id BIGINT NOT NULL REFERENCES client_projects(id),
        step TEXT NOT NULL,
        data JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE project_ai_jobs (
        id BIGSERIAL PRIMARY KEY,
        project_id BIGINT NOT NULL REFERENCES client_projects(id),
        spec_version INTEGER NOT NULL,
        job_type TEXT NOT NULL,
        status TEXT NOT NULL,
        requested_by_admin TEXT NOT NULL,
        UNIQUE (project_id, spec_version, job_type)
      );
    `);

    originalAdminTelegramId = process.env.TELEGRAM_ADMIN_ID;
    process.env.TELEGRAM_ADMIN_ID = '7001';

    await t.test('accepts a matching active review and atomically enqueues ANALYST', async () => {
      const fixture = await createFixture();
      const result = await projectDb.approveProjectSpec({
        telegramUserId: fixture.telegramUserId,
        projectId: fixture.projectId,
        spec: fixture.finalSpec
      });
      assert.equal(result.status, 'approved');
      assert.equal(Number(result.version), 1);
      assert.equal(result.analystJob.status, 'queued');

      const saved = await isolatedPool.query(
        `SELECT p.status, s.spec, e.details,
          (SELECT COUNT(*)::int FROM client_intake_sessions i
           WHERE i.project_id = p.id) AS remaining_sessions
         FROM client_projects p
         JOIN project_specs s ON s.project_id = p.id
         JOIN project_events e ON e.project_id = p.id
         WHERE p.id = $1 AND s.version = 1 AND e.event_type = 'spec_approved'`,
        [fixture.projectId]
      );
      assert.equal(saved.rows[0].status, 'spec_approved');
      assert.equal(saved.rows[0].remaining_sessions, 0);
      assert.equal(saved.rows[0].details.orchestrationPlanFingerprint, fixture.fingerprint);
      assert.equal(saved.rows[0].details.orchestrationRoute, 'existing_custom_project_pipeline');
      assert.equal(saved.rows[0].details.approvalSource, 'customer');
      assert.equal(saved.rows[0].details.analystJobId, String(result.analystJob.id));
      const queued = await isolatedPool.query(
        'SELECT status, requested_by_admin FROM project_ai_jobs WHERE project_id = $1 AND spec_version = 1 AND job_type = $2',
        [fixture.projectId, 'analysis']
      );
      assert.equal(queued.rowCount, 1);
      assert.equal(queued.rows[0].status, 'queued');
      assert.equal(queued.rows[0].requested_by_admin, '7001');
      assert.equal(
        saved.rows[0].spec.orchestrationPlan.sourceFingerprint,
        fixture.fingerprint
      );
    });

    await t.test('rejects approval without an active review session', async () => {
      const fixture = await createFixture({ omitSession: true });
      fixture.sessionExpected = false;
      await assertRejectedWithoutPartialApproval(fixture, /جلسة مراجعة نشطة/);
    });

    await t.test('rejects a session that is not at the review step', async () => {
      const fixture = await createFixture({ step: 'ai_intake' });
      await assertRejectedWithoutPartialApproval(fixture, /جلسة مراجعة نشطة/);
    });

    await t.test('rejects a spec that differs from what the customer reviewed', async () => {
      const fixture = await createFixture();
      const changed = { ...fixture.baseSpec, description: 'Changed after review' };
      const changedFingerprint = createOrchestrationSpecFingerprint(changed);
      fixture.finalSpec = {
        ...changed,
        orchestrationPlan: {
          ...fixture.approvedPlan,
          sourceFingerprint: changedFingerprint
        }
      };
      await assertRejectedWithoutPartialApproval(fixture, /لا تطابق المواصفات/);
    });

    await t.test('rejects a missing central analysis or approved plan', async () => {
      const fixture = await createFixture();
      fixture.finalSpec = { projectName: 'No central analysis' };
      await assertRejectedWithoutPartialApproval(fixture, /دون تحليل العقل المركزي/);
    });

    await t.test('rejects a plan that enables dispatch or side effects', async () => {
      const fixture = await createFixture({ planChanges: { dispatchAllowed: true } });
      await assertRejectedWithoutPartialApproval(fixture, /لا تطابق المواصفات/);
    });

    await t.test('rejects a stale or malformed plan fingerprint', async () => {
      const fixture = await createFixture({ planChanges: { sourceFingerprint: 'a'.repeat(64) } });
      await assertRejectedWithoutPartialApproval(fixture, /لا تطابق المواصفات/);
    });

    await t.test('rejects projects that are no longer collecting requirements', async () => {
      const fixture = await createFixture({ status: 'spec_approved' });
      await assert.rejects(
        () => projectDb.approveProjectSpec({
          telegramUserId: fixture.telegramUserId,
          projectId: fixture.projectId,
          spec: fixture.finalSpec
        }),
        /لم يعد المشروع في مرحلة جمع المتطلبات/
      );
      const state = await isolatedPool.query(
        'SELECT status FROM client_projects WHERE id = $1',
        [fixture.projectId]
      );
      assert.equal(state.rows[0].status, 'spec_approved');
    });
  } finally {
    if (typeof originalAdminTelegramId === 'undefined') delete process.env.TELEGRAM_ADMIN_ID;
    else process.env.TELEGRAM_ADMIN_ID = originalAdminTelegramId;
    if (sharedPool && originalConnect) sharedPool.connect = originalConnect;
    if (sharedPool && originalQuery) sharedPool.query = originalQuery;
    if (isolatedPool) await isolatedPool.end();
    await adminPool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await adminPool.end();
  }
});
