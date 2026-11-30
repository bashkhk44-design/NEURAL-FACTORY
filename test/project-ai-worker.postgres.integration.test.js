'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createProjectAnalysisWorker } = require('../project-ai-worker');
const { createOrchestrationSpecFingerprint } = require('../approved-orchestration-plan');

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(databaseUrl);
let adminPool;
let pool;
let schema;
const approvedSpec = {
  description: 'test',
  orchestrationAnalysis: {
    requestedCapabilityKeys: [],
    missingRequirements: [],
    requiresCustomBuild: true
  }
};
const approvedPlan = {
  mode: 'dry_run',
  route: 'existing_custom_project_pipeline',
  approvalState: 'customer_approved',
  requiresCustomerApproval: false,
  dispatchAllowed: false,
  sideEffects: [],
  missingRequirements: [],
  sourceFingerprint: createOrchestrationSpecFingerprint(approvedSpec)
};

test('project AI worker uses real PostgreSQL leases, recovery, and attempt fencing', {
  skip: !enabled && 'DATABASE_URL is required for disposable PostgreSQL integration'
}, async t => {
  adminPool = new Pool({ connectionString: databaseUrl, max: 1 });
  schema = 'project_ai_worker_' + process.pid + '_' + Date.now();
  await adminPool.query('CREATE SCHEMA ' + schema);
  pool = new Pool({
    connectionString: databaseUrl,
    options: '-c search_path=' + schema,
    max: 4
  });

  try {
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
        approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (project_id, version)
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

    async function seedProject({ version = 1, jobType = 'analysis', status = 'queued', startedAt = null } = {}) {
      const client = await pool.query(
        'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
        [100000 + Math.floor(Math.random() * 800000), 'Integration']
      );
      const project = await pool.query(
        `INSERT INTO client_projects (client_id, name, business_type, status)
         VALUES ($1, 'Integration project', 'store', 'spec_approved') RETURNING id`,
        [client.rows[0].id]
      );
      await pool.query(
        `INSERT INTO project_specs (project_id, version, status, spec)
         VALUES ($1, $2, 'approved', $3::jsonb)`,
        [project.rows[0].id, version, JSON.stringify(approvedSpec)]
      );
      const job = await pool.query(
        `INSERT INTO project_ai_jobs
          (project_id, spec_version, job_type, status, requested_by_admin, started_at)
         VALUES ($1, $2, $3, $4, '7001', $5) RETURNING id`,
        [project.rows[0].id, version, jobType, status, startedAt]
      );
      return { projectId: Number(project.rows[0].id), jobId: Number(job.rows[0].id) };
    }

    await t.test('claims and completes an analysis job using real row locks', async () => {
      const seeded = await seedProject();
      const notices = [];
      const worker = createProjectAnalysisWorker({
        pool,
        analyze: async ({ project }) => ({
          readiness: 'ready_for_design',
          text: 'PostgreSQL integration passed',
          structured: { project_id: project.project_id }
        }),
        logger: { info() {}, error(error) { throw error instanceof Error ? error : new Error(String(error)); } },
        notifyAdmin: async (...args) => notices.push(args)
      });
      assert.equal(await worker.processOne(), true);
      const result = await pool.query(
        'SELECT status, analysis FROM project_ai_jobs WHERE id = $1',
        [seeded.jobId]
      );
      const attempts = await pool.query(
        'SELECT status, result FROM project_ai_job_attempts WHERE job_id = $1',
        [seeded.jobId]
      );
      assert.equal(result.rows[0].status, 'completed');
      assert.equal(attempts.rows.length, 1);
      assert.equal(attempts.rows[0].status, 'completed');
      assert.equal(notices.length, 1);
    });

    await t.test('a new retry cycle can run after three historical attempts', async () => {
      const seeded = await seedProject();
      await pool.query(
        `INSERT INTO project_ai_job_attempts (job_id, attempt_no, retry_cycle, status)
         VALUES ($1, 1, 1, 'failed'), ($1, 2, 1, 'failed'), ($1, 3, 1, 'failed')`,
        [seeded.jobId]
      );
      // This is the durable state transition performed by the admin requeue path:
      // preserve all attempts and advance only the retry cycle.
      await pool.query(
        `UPDATE project_ai_jobs
         SET status = 'queued', retry_cycle = 2, started_at = NULL
         WHERE id = $1`,
        [seeded.jobId]
      );
      const worker = createProjectAnalysisWorker({
        pool,
        maxAttempts: 3,
        analyze: async () => ({ readiness: 'ready_for_design', text: 'retry cycle passed' }),
        logger: { info() {}, error(error) { throw error instanceof Error ? error : new Error(String(error)); } },
        notifyAdmin: async () => {}
      });
      assert.equal(await worker.processOne(), true);
      const attempts = await pool.query(
        'SELECT attempt_no, retry_cycle, status FROM project_ai_job_attempts WHERE job_id = $1 ORDER BY attempt_no',
        [seeded.jobId]
      );
      assert.equal(attempts.rows.length, 4, 'historical attempts must remain intact');
      assert.deepEqual(attempts.rows.map(row => Number(row.attempt_no)), [1, 2, 3, 4]);
      assert.equal(Number(attempts.rows[3].retry_cycle), 2);
      assert.equal(attempts.rows[3].status, 'completed');
    });


    await t.test('processes a design job only after a completed ready analyst result', async () => {
      const seeded = await seedProject({ jobType: 'design' });
      await pool.query(
        `INSERT INTO project_ai_jobs
          (project_id, spec_version, job_type, status, requested_by_admin, analysis)
         VALUES ($1, 1, 'analysis', 'completed', '7001', $2::jsonb)`,
        [seeded.projectId, JSON.stringify({ readiness: 'ready_for_design', text: 'approved analysis', orchestrationPlan: approvedPlan })]
      );
      const notices = [];
      const worker = createProjectAnalysisWorker({
        pool,
        design: async ({ project, analysis }) => {
          assert.equal(Number(project.project_id), seeded.projectId);
          assert.equal(analysis.readiness, 'ready_for_design');
          return { text: 'PostgreSQL design document', model: 'integration-model' };
        },
        logger: { info() {}, error(error) { throw error instanceof Error ? error : new Error(String(error)); } },
        notifyAdmin: async (...args) => notices.push(args)
      });
      assert.equal(await worker.processOne(), true);
      const result = await pool.query(
        'SELECT status, analysis FROM project_ai_jobs WHERE id = $1',
        [seeded.jobId]
      );
      assert.equal(result.rows[0].status, 'completed');
      assert.equal(result.rows[0].analysis.text, 'PostgreSQL design document');
      assert.equal(notices.length, 1);
      assert.equal(
        notices[0][2].reply_markup.inline_keyboard[0][0].callback_data,
        'project:design:review:' + seeded.projectId + ':' + seeded.jobId
      );
    });

    await t.test('two workers cannot claim the same queued analysis job concurrently', async () => {
      const seeded = await seedProject();
      let analyzeCalls = 0;
      let signalAnalysisStarted;
      let releaseAnalysis;
      const analysisStarted = new Promise(resolve => { signalAnalysisStarted = resolve; });
      const heldAnalysis = new Promise(resolve => { releaseAnalysis = resolve; });
      const createWorker = () => createProjectAnalysisWorker({
        pool,
        analyze: async () => {
          analyzeCalls += 1;
          signalAnalysisStarted();
          await heldAnalysis;
          return { readiness: 'ready_for_design', text: 'single concurrent claim' };
        },
        logger: { info() {}, error(error) { throw error instanceof Error ? error : new Error(String(error)); } },
        notifyAdmin: async () => {}
      });

      const workerResults = Promise.all([
        createWorker().processOne(),
        createWorker().processOne()
      ]);
      await analysisStarted;
      releaseAnalysis();
      const results = await workerResults;

      assert.deepEqual(results.filter(Boolean).length, 1, 'exactly one worker must claim the queued job');
      assert.equal(analyzeCalls, 1, 'the analysis handler must execute only once');
      const job = await pool.query(
        'SELECT status FROM project_ai_jobs WHERE id = $1',
        [seeded.jobId]
      );
      const attempts = await pool.query(
        'SELECT status FROM project_ai_job_attempts WHERE job_id = $1',
        [seeded.jobId]
      );
      assert.equal(job.rows[0].status, 'completed');
      assert.equal(attempts.rowCount, 1);
      assert.equal(attempts.rows[0].status, 'completed');
    });

    await t.test('recovery requeues expired analysis and design leases for durable workers', async () => {
      const analysis = await seedProject({
        status: 'running',
        startedAt: new Date(Date.now() - 300000)
      });
      const design = await seedProject({
        jobType: 'design',
        status: 'running',
        startedAt: new Date(Date.now() - 300000)
      });
      await pool.query(
        `INSERT INTO project_ai_job_attempts (job_id, attempt_no, retry_cycle, status)
         VALUES ($1, 1, 1, 'failed'), ($1, 2, 1, 'failed'), ($1, 3, 1, 'running')`,
        [analysis.jobId]
      );
      await pool.query(
        `INSERT INTO project_ai_job_attempts (job_id, attempt_no, retry_cycle, status)
         VALUES ($1, 3, 1, 'running')`,
        [design.jobId]
      );
      const worker = createProjectAnalysisWorker({
        pool,
        analyze: async () => { throw new Error('no queued job expected'); },
        logger: { info() {}, error(error) { throw error instanceof Error ? error : new Error(String(error)); } },
        notifyAdmin: async () => {}
      });
      await worker.processOne();
      const states = await pool.query(
        'SELECT id, status FROM project_ai_jobs WHERE id = ANY($1::bigint[]) ORDER BY id',
        [[analysis.jobId, design.jobId]]
      );
      assert.deepEqual(states.rows.map(row => row.status), ['failed', 'queued']);
    });

    await t.test('a recovered old attempt cannot supersede a newer running attempt', async () => {
      const seeded = await seedProject();
      let releaseAnalysis;
      let analysisStarted;
      const started = new Promise(resolve => { analysisStarted = resolve; });
      const held = new Promise(resolve => { releaseAnalysis = resolve; });
      const notices = [];
      const worker = createProjectAnalysisWorker({
        pool,
        analyze: async () => {
          analysisStarted();
          await held;
          return { readiness: 'ready_for_design', text: 'stale result' };
        },
        logger: { info() {}, error() {} },
        notifyAdmin: async (...args) => notices.push(args)
      });
      const processing = worker.processOne();
      await started;
      const oldAttempt = await pool.query(
        'SELECT id FROM project_ai_job_attempts WHERE job_id = $1 ORDER BY attempt_no DESC LIMIT 1',
        [seeded.jobId]
      );
      await pool.query('BEGIN');
      try {
        await pool.query(
          `UPDATE project_ai_job_attempts SET status = 'failed'
           WHERE id = $1 AND status = 'running'`,
          [oldAttempt.rows[0].id]
        );
        await pool.query(
          `UPDATE project_ai_jobs SET status = 'queued', started_at = NULL
           WHERE id = $1`,
          [seeded.jobId]
        );
        await pool.query(
          `INSERT INTO project_ai_job_attempts (job_id, attempt_no, retry_cycle, status)
           VALUES ($1, 2, 1, 'running')`,
          [seeded.jobId]
        );
        await pool.query(
          `UPDATE project_ai_jobs SET status = 'running', started_at = NOW()
           WHERE id = $1`,
          [seeded.jobId]
        );
        await pool.query(
          `INSERT INTO project_specs (project_id, version, status, spec)
           VALUES ($1, 2, 'approved', $2::jsonb)`,
          [seeded.projectId, JSON.stringify({ description: 'newer approved spec' })]
        );
        await pool.query('COMMIT');
      } catch (error) {
        await pool.query('ROLLBACK');
        throw error;
      }
      releaseAnalysis();
      await processing;
      const state = await pool.query(
        `SELECT j.status, a.status AS latest_attempt
         FROM project_ai_jobs j
         JOIN LATERAL (
           SELECT status FROM project_ai_job_attempts
           WHERE job_id = j.id ORDER BY attempt_no DESC LIMIT 1
         ) a ON TRUE
         WHERE j.id = $1`,
        [seeded.jobId]
      );
      assert.equal(state.rows[0].status, 'running');
      assert.equal(state.rows[0].latest_attempt, 'running');
      assert.equal(notices.length, 0);
    });
  } finally {
    if (pool) await pool.end();
    if (schema) await adminPool.query('DROP SCHEMA ' + schema + ' CASCADE');
    if (adminPool) await adminPool.end();
  }
});
