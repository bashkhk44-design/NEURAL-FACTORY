'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createProjectAnalysisWorker } = require('../project-ai-worker');
const {
  createClientClarificationRequest,
  getPendingClientClarification,
  answerClientClarification,
  hasProcessedClientClarificationUpdate,
  cancelClientClarification
} = require('../project-spec-clarifications');

const databaseUrl = process.env.DATABASE_URL;

test('customer analyst clarification persists safely in disposable PostgreSQL', {
  skip: !databaseUrl && 'DATABASE_URL is required for disposable PostgreSQL integration'
}, async () => {
  const adminPool = new Pool({ connectionString: databaseUrl, max: 1 });
  const schema = 'client_clarification_' + process.pid + '_' + Date.now();
  let pool;
  try {
    await adminPool.query('CREATE SCHEMA ' + schema);
    pool = new Pool({
      connectionString: databaseUrl,
      options: '-c search_path=' + schema,
      max: 3
    });
    await pool.query(`
      CREATE TABLE clients (
        id BIGSERIAL PRIMARY KEY,
        telegram_user_id BIGINT NOT NULL UNIQUE,
        telegram_username TEXT,
        first_name TEXT
      );
      CREATE TABLE client_projects (
        id BIGSERIAL PRIMARY KEY,
        client_id BIGINT NOT NULL REFERENCES clients(id),
        name TEXT NOT NULL DEFAULT 'Integration project',
        business_type TEXT NOT NULL DEFAULT 'store',
        status TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE project_specs (
        id BIGSERIAL PRIMARY KEY,
        project_id BIGINT NOT NULL REFERENCES client_projects(id),
        version INTEGER NOT NULL,
        spec JSONB NOT NULL,
        status TEXT NOT NULL,
        approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (project_id, version)
      );
      CREATE TABLE client_conversations (
        id BIGSERIAL PRIMARY KEY,
        project_id BIGINT NOT NULL REFERENCES client_projects(id),
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE project_events (
        id BIGSERIAL PRIMARY KEY,
        project_id BIGINT NOT NULL REFERENCES client_projects(id),
        event_type TEXT NOT NULL,
        details JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE project_ai_jobs (
        id BIGSERIAL PRIMARY KEY,
        project_id BIGINT NOT NULL REFERENCES client_projects(id),
        spec_version INTEGER NOT NULL,
        job_type TEXT NOT NULL DEFAULT 'analysis',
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

    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id) VALUES (9001001) RETURNING id'
    );
    const project = await pool.query(
      `INSERT INTO client_projects (client_id, status)
       VALUES ($1, 'spec_approved') RETURNING id`,
      [client.rows[0].id]
    );
    const projectId = Number(project.rows[0].id);
    await pool.query(
      `INSERT INTO project_specs (project_id, version, spec, status)
       VALUES ($1, 1, $2::jsonb, 'approved')`,
      [projectId, JSON.stringify({ business_type: 'store', clarifications: [] })]
    );

    const request = await createClientClarificationRequest({
      pool,
      projectId,
      expectedSpecVersion: 1,
      questionIndex: 0,
      question: 'هل يوجد توصيل للطلبات؟',
      adminTelegramId: '7001'
    });
    assert.equal(request.telegramUserId, '9001001');

    const pending = await getPendingClientClarification({
      pool,
      telegramUserId: '9001001'
    });
    assert.equal(pending.isCurrent, true);
    assert.equal(pending.specVersion, 1);
    assert.equal(pending.question, 'هل يوجد توصيل للطلبات؟');

    await assert.rejects(
      () => answerClientClarification({
        pool,
        telegramUserId: '9002002',
        answer: 'نعم',
        telegramUpdateId: 5001
      }),
      /حساب العميل غير موجود/
    );

    const answer = await answerClientClarification({
      pool,
      telegramUserId: '9001001',
      answer: 'نعم، داخل المدينة',
      telegramUpdateId: 5001
    });
    assert.equal(answer.projectId, projectId);
    assert.equal(answer.previousVersion, 1);
    assert.equal(answer.version, 2);
    assert.equal(answer.aiJobStatus, 'queued');

    const currentSpec = await pool.query(
      `SELECT version, spec FROM project_specs
       WHERE project_id = $1 AND status = 'approved'
       ORDER BY version DESC LIMIT 1`,
      [projectId]
    );
    assert.equal(Number(currentSpec.rows[0].version), 2);
    assert.equal(currentSpec.rows[0].spec.clarifications[0].answer, 'نعم، داخل المدينة');

    const queued = await pool.query(
      `SELECT status, job_type, spec_version FROM project_ai_jobs
       WHERE project_id = $1`,
      [projectId]
    );
    assert.equal(queued.rowCount, 1);
    assert.equal(queued.rows[0].status, 'queued');
    assert.equal(queued.rows[0].job_type, 'analysis');
    assert.equal(Number(queued.rows[0].spec_version), 2);

    const notices = [];
    const worker = createProjectAnalysisWorker({
      pool,
      analyze: async ({ project: approvedProject }) => {
        assert.equal(Number(approvedProject.project_id), projectId);
        assert.equal(Number(approvedProject.spec_version), 2);
        assert.equal(approvedProject.spec.clarifications[0].answer, 'نعم، داخل المدينة');
        return {
          readiness: 'needs_clarification',
          text: 'The customer reply was analysed successfully.',
          structured: {
            blockingQuestions: [{
              question: 'ما أوقات العمل؟',
              reason: 'Business hours are still missing.'
            }]
          }
        };
      },
      logger: { info() {}, error(error) { throw error instanceof Error ? error : new Error(String(error)); } },
      notifyAdmin: async (...args) => notices.push(args)
    });
    assert.equal(await worker.processOne(), true,
      'the durable analysis job created by the customer answer must be consumed');
    const completedJob = await pool.query(
      'SELECT status, analysis FROM project_ai_jobs WHERE project_id = $1 AND spec_version = 2',
      [projectId]
    );
    assert.equal(completedJob.rows[0].status, 'completed');
    assert.equal(completedJob.rows[0].analysis.readiness, 'needs_clarification');
    const completedAttempt = await pool.query(
      `SELECT status FROM project_ai_job_attempts
       WHERE job_id = (SELECT id FROM project_ai_jobs WHERE project_id = $1 AND spec_version = 2)`,
      [projectId]
    );
    assert.equal(completedAttempt.rows[0].status, 'completed');
    assert.equal(notices.length, 1);
    assert.equal(
      notices[0][2].reply_markup.inline_keyboard[0][0].callback_data,
      'project:clarify:' + projectId + ':2:0'
    );

    assert.equal(await hasProcessedClientClarificationUpdate({
      pool,
      telegramUserId: '9001001',
      telegramUpdateId: 5001
    }), true);

    const duplicateAnswer = await answerClientClarification({
      pool,
      telegramUserId: '9001001',
      answer: 'إجابة مكررة',
      telegramUpdateId: 5001
    });
    assert.equal(duplicateAnswer.duplicate, true);
    assert.equal(duplicateAnswer.version, 2);

    const nextRequest = await createClientClarificationRequest({
      pool,
      projectId,
      expectedSpecVersion: 2,
      questionIndex: 0,
      question: 'ما أوقات العمل؟',
      adminTelegramId: '7001'
    });
    await pool.query(
      `INSERT INTO project_specs (project_id, version, spec, status)
       VALUES ($1, 3, $2::jsonb, 'approved')`,
      [projectId, JSON.stringify({ business_type: 'store', clarifications: [] })]
    );
    await assert.rejects(
      () => answerClientClarification({
        pool,
        telegramUserId: '9001001',
        answer: 'جواب قديم',
        telegramUpdateId: 5002
      }),
      /انتهت صلاحية السؤال/
    );
    const stale = await getPendingClientClarification({
      pool,
      telegramUserId: '9001001'
    });
    assert.equal(stale.isCurrent, false);
    const staleRequest = await pool.query(
      "SELECT metadata->>'status' AS status FROM client_conversations WHERE id = $1",
      [nextRequest.requestId]
    );
    assert.equal(staleRequest.rows[0].status, 'stale');
    await assert.rejects(
      () => answerClientClarification({
        pool,
        telegramUserId: '9001001',
        answer: 'إجابة بعد انتهاء الطلب',
        telegramUpdateId: 5003
      }),
      /لا يوجد مشروع معتمد ينتظر إجابة توضيحية/
    );

    const cancellable = await createClientClarificationRequest({
      pool,
      projectId,
      expectedSpecVersion: 3,
      questionIndex: 0,
      question: 'هل تقبلون الدفع عند الاستلام؟',
      adminTelegramId: '7001'
    });
    const cancelled = await cancelClientClarification({
      pool,
      telegramUserId: '9001001'
    });
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.projectId, projectId);
    const cancelledRow = await pool.query(
      "SELECT metadata->>'status' AS status FROM client_conversations WHERE id = $1",
      [cancellable.requestId]
    );
    assert.equal(cancelledRow.rows[0].status, 'cancelled');

    const events = await pool.query(
      'SELECT event_type FROM project_events WHERE project_id = $1 ORDER BY id',
      [projectId]
    );
    assert.deepEqual(events.rows.map(row => row.event_type), [
      'client_analyst_clarification_answered',
      'client_analyst_clarification_cancelled'
    ]);
  } finally {
    if (pool) await pool.end();
    await adminPool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await adminPool.end();
  }
});
