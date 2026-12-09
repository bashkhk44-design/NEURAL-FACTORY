'use strict';

const { pool } = require('./db');
const { assertAuthorizedManager } = require('./project-authorization');
const { redactSensitiveData } = require('./lib/secret-redaction');
const { safeErrorSummary } = require('./lib/safe-error-summary');

async function initProjectAiJobsDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS project_ai_jobs (
      id BIGSERIAL PRIMARY KEY,
      project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
      spec_version INTEGER NOT NULL,
      job_type TEXT NOT NULL DEFAULT 'analysis',
      retry_cycle INTEGER NOT NULL DEFAULT 1 CHECK (retry_cycle >= 1),
      status TEXT NOT NULL DEFAULT 'queued',
      requested_by_admin TEXT NOT NULL,
      analysis JSONB,
      error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      started_at TIMESTAMPTZ,
      completed_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (project_id, spec_version, job_type)
    )
  `);

  // CREATE TABLE IF NOT EXISTS does not upgrade older installations.
  // Reconcile timestamps and retry-cycle state because legacy job tables may
  // predate the worker lease and retry-cycle migrations.
  await pool.query(`
    ALTER TABLE project_ai_jobs
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS error TEXT,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ADD COLUMN IF NOT EXISTS retry_cycle INTEGER NOT NULL DEFAULT 1
  `);
  await pool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'project_ai_jobs_retry_cycle_positive'
          AND conrelid = 'project_ai_jobs'::regclass
      ) THEN
        ALTER TABLE project_ai_jobs
          ADD CONSTRAINT project_ai_jobs_retry_cycle_positive CHECK (retry_cycle >= 1);
      END IF;
    END
    $$
  `);
  // Preserve the best available historical start marker for running legacy jobs.
  await pool.query(`
    UPDATE project_ai_jobs
    SET started_at = created_at
    WHERE status = 'running' AND started_at IS NULL
  `);

  // Reconcile older installations where CREATE TABLE IF NOT EXISTS preserved
  // project_ai_jobs without the uniqueness required by ON CONFLICT callers.
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS project_ai_jobs_project_spec_type_uq
    ON project_ai_jobs(project_id, spec_version, job_type)
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS project_ai_job_attempts (
      id BIGSERIAL PRIMARY KEY,
      job_id BIGINT NOT NULL REFERENCES project_ai_jobs(id) ON DELETE CASCADE,
      attempt_no INTEGER NOT NULL,
      retry_cycle INTEGER NOT NULL DEFAULT 1 CHECK (retry_cycle >= 1),
      status TEXT NOT NULL DEFAULT 'running',
      result JSONB,
      error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      completed_at TIMESTAMPTZ,
      UNIQUE (job_id, attempt_no)
    )
  `);

  // The retry-cycle migration can predate creation of this legacy table.
  await pool.query(`
    ALTER TABLE project_ai_job_attempts
      ADD COLUMN IF NOT EXISTS retry_cycle INTEGER NOT NULL DEFAULT 1
  `);
  await pool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'project_ai_job_attempts_retry_cycle_positive'
          AND conrelid = 'project_ai_job_attempts'::regclass
      ) THEN
        ALTER TABLE project_ai_job_attempts
          ADD CONSTRAINT project_ai_job_attempts_retry_cycle_positive CHECK (retry_cycle >= 1);
      END IF;
    END
    $$
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS project_ai_job_attempts_job_idx
    ON project_ai_job_attempts(job_id, attempt_no DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS project_ai_job_attempts_cycle_idx
    ON project_ai_job_attempts(job_id, retry_cycle, attempt_no DESC)
  `);
}

async function createProjectAiJob({
  projectId,
  adminTelegramId,
  jobType = 'analysis'
}) {
  assertAuthorizedManager(adminTelegramId);
  const result = await pool.query(`
    INSERT INTO project_ai_jobs
      (project_id, spec_version, job_type, status, requested_by_admin)
    SELECT
      p.id, s.version, $3, 'queued', $2
    FROM client_projects p
    JOIN LATERAL (
      SELECT version
      FROM project_specs
      WHERE project_id = p.id AND status = 'approved'
      ORDER BY version DESC
      LIMIT 1
    ) s ON TRUE
    WHERE p.id = $1 AND p.status = 'spec_approved'
    ON CONFLICT (project_id, spec_version, job_type)
    DO UPDATE SET
      status = 'queued',
      retry_cycle = project_ai_jobs.retry_cycle + 1,
      error = NULL,
      started_at = NULL,
      completed_at = NULL,
      requested_by_admin = EXCLUDED.requested_by_admin,
      updated_at = NOW()
    WHERE project_ai_jobs.status = 'failed'
    RETURNING *
  `, [projectId, String(adminTelegramId), jobType]);

  if (result.rows[0]) return result.rows[0];

  const existing = await pool.query(`
    SELECT j.*
    FROM project_ai_jobs j
    JOIN client_projects p
      ON p.id = j.project_id
     AND p.status = 'spec_approved'
    JOIN LATERAL (
      SELECT version
      FROM project_specs
      WHERE project_id = p.id
        AND status = 'approved'
      ORDER BY version DESC
      LIMIT 1
    ) s ON s.version = j.spec_version
    WHERE j.project_id = $1
      AND j.job_type = $2
    ORDER BY j.id DESC
    LIMIT 1
  `, [projectId, jobType]);

  if (existing.rows[0]) return existing.rows[0];

  throw new Error('المشروع غير معتمد أو لا توجد مواصفات معتمدة');
}

async function enqueueApprovedProjectAnalysisJob({
  transactionClient,
  projectId,
  specVersion,
  notificationAdminTelegramId
}) {
  if (!transactionClient || typeof transactionClient.query !== 'function') {
    throw new Error('Atomic ANALYST enqueue requires the active approval transaction.');
  }
  if (!/^\\d+$/.test(String(projectId || '')) ||
      !Number.isSafeInteger(Number(specVersion)) || Number(specVersion) < 1 ||
      !/^\\d+$/.test(String(notificationAdminTelegramId || ''))) {
    throw new Error('Approved ANALYST job identity or notification recipient is invalid.');
  }

  // requested_by_admin is also the durable worker's existing notification
  // destination. For customer-triggered enqueue, use the configured factory
  // administrator as the notification recipient; the approval event records
  // that the customer initiated the job.
  const inserted = await transactionClient.query(`
    INSERT INTO project_ai_jobs
      (project_id, spec_version, job_type, status, requested_by_admin)
    SELECT p.id, s.version, 'analysis', 'queued', $3
    FROM client_projects p
    JOIN project_specs s
      ON s.project_id = p.id
     AND s.version = $2
     AND s.status = 'approved'
    WHERE p.id = $1
      AND p.status = 'spec_approved'
    ON CONFLICT (project_id, spec_version, job_type) DO NOTHING
    RETURNING id, project_id, spec_version, job_type, status, requested_by_admin
  `, [String(projectId), Number(specVersion), String(notificationAdminTelegramId)]);

  if (inserted.rows[0]) return { ...inserted.rows[0], created: true };

  const existing = await transactionClient.query(`
    SELECT id, project_id, spec_version, job_type, status, requested_by_admin
    FROM project_ai_jobs
    WHERE project_id = $1 AND spec_version = $2 AND job_type = 'analysis'
    FOR UPDATE
  `, [String(projectId), Number(specVersion)]);

  if (!existing.rows[0]) {
    throw new Error('Approved ANALYST job could not be created or recovered.');
  }
  return { ...existing.rows[0], created: false };
}

async function getLatestCompletedProjectAiJob({
  projectId,
  jobType = 'analysis'
}) {
  const result = await pool.query(`
    SELECT j.*
    FROM project_ai_jobs j
    JOIN client_projects p
      ON p.id = j.project_id
     AND p.status = 'spec_approved'
    JOIN LATERAL (
      SELECT version
      FROM project_specs
      WHERE project_id = p.id
        AND status = 'approved'
      ORDER BY version DESC
      LIMIT 1
    ) s ON s.version = j.spec_version
    WHERE j.project_id = $1
      AND j.job_type = $2
      AND j.status = 'completed'
    ORDER BY j.id DESC
    LIMIT 1
  `, [projectId, jobType]);

  return result.rows[0] || null;
}

async function getProjectAiJobAttempts(jobId) {
  const result = await pool.query(`
    SELECT *
    FROM project_ai_job_attempts
    WHERE job_id = $1
    ORDER BY attempt_no ASC
  `, [jobId]);

  return result.rows;
}

async function startProjectAiJobAttempt(jobId, { allowCompleted = false } = {}) {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const selected = await client.query(`
      SELECT *
      FROM project_ai_jobs
      WHERE id = $1
      FOR UPDATE
    `, [jobId]);

    const job = selected.rows[0];

    if (!job) {
      throw new Error('مهمة الذكاء الاصطناعي غير موجودة.');
    }

    if (job.status === 'running') {
      throw new Error('المرحلة قيد التنفيذ بالفعل.');
    }

    if (job.status === 'completed' && !allowCompleted) {
      await client.query('COMMIT');
      return null;
    }

    const count = await client.query(`
      SELECT COALESCE(MAX(attempt_no), 0) + 1 AS next_attempt
      FROM project_ai_job_attempts
      WHERE job_id = $1
    `, [jobId]);

    const attemptNo = Number(count.rows[0].next_attempt);

    const inserted = await client.query(`
      INSERT INTO project_ai_job_attempts
        (job_id, attempt_no, retry_cycle, status)
      VALUES ($1, $2, $3, 'running')
      RETURNING *
    `, [jobId, attemptNo, Number(job.retry_cycle || 1)]);

    await client.query(`
      UPDATE project_ai_jobs
      SET status = 'running',
          started_at = NOW(),
          completed_at = NULL,
          error = NULL,
          updated_at = NOW()
      WHERE id = $1
    `, [jobId]);

    await client.query('COMMIT');
    return inserted.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function completeProjectAiJobAttempt(attemptId, jobId, result) {
  // Enforce redaction at the persistence boundary, regardless of caller behavior.
  const safeResult = redactSensitiveData(result).value;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // The job row is the serialization point shared with lease recovery.
    // Never mutate an attempt before proving it is still the latest owner.
    const ownedJob = await client.query(`
      SELECT id
      FROM project_ai_jobs
      WHERE id = $1 AND status = 'running'
      FOR UPDATE
    `, [jobId]);

    if (!ownedJob.rowCount) {
      throw new Error('لم تعد المهمة قيد التنفيذ؛ رُفضت نتيجة المحاولة القديمة.');
    }

    const latestAttempt = await client.query(`
      SELECT id, status
      FROM project_ai_job_attempts
      WHERE job_id = $1
      ORDER BY id DESC
      LIMIT 1
      FOR UPDATE
    `, [jobId]);

    if (!latestAttempt.rows[0] ||
        String(latestAttempt.rows[0].id) !== String(attemptId) ||
        latestAttempt.rows[0].status !== 'running') {
      throw new Error('لم تعد المحاولة تملك المرحلة؛ رُفضت النتيجة القديمة.');
    }

    const savedAttempt = await client.query(`
      UPDATE project_ai_job_attempts
      SET status = 'completed',
          result = $2::jsonb,
          error = NULL,
          completed_at = NOW()
      WHERE id = $1 AND job_id = $3 AND status = 'running'
      RETURNING id
    `, [attemptId, JSON.stringify(safeResult), jobId]);

    if (!savedAttempt.rowCount) {
      throw new Error('تعذر حفظ نتيجة محاولة التنفيذ.');
    }

    const savedJob = await client.query(`
      UPDATE project_ai_jobs
      SET status = 'completed',
          analysis = $2::jsonb,
          error = NULL,
          completed_at = NOW(),
          updated_at = NOW()
      WHERE id = $1 AND status = 'running'
      RETURNING *
    `, [jobId, JSON.stringify(safeResult)]);

    if (!savedJob.rowCount) {
      throw new Error('تعذر تحديث حالة المرحلة.');
    }

    await client.query('COMMIT');
    return savedJob.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function failProjectAiJobAttempt(attemptId, jobId, error) {
  // Never persist provider/database error text; it may contain credentials.
  const message = safeErrorSummary(error, 'Project AI job failed');
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Match the job -> attempt lock order used by recovery and completion.
    const ownedJob = await client.query(`
      SELECT id
      FROM project_ai_jobs
      WHERE id = $1 AND status = 'running'
      FOR UPDATE
    `, [jobId]);

    if (!ownedJob.rowCount) {
      throw new Error('لم تعد المهمة قيد التنفيذ؛ رُفض تحديث المحاولة القديمة.');
    }

    const latestAttempt = await client.query(`
      SELECT id, status
      FROM project_ai_job_attempts
      WHERE job_id = $1
      ORDER BY id DESC
      LIMIT 1
      FOR UPDATE
    `, [jobId]);

    if (!latestAttempt.rows[0] ||
        String(latestAttempt.rows[0].id) !== String(attemptId) ||
        latestAttempt.rows[0].status !== 'running') {
      throw new Error('لم تعد المحاولة تملك المرحلة؛ رُفض تحديث الفشل القديم.');
    }

    const failedAttempt = await client.query(`
      UPDATE project_ai_job_attempts
      SET status = 'failed',
          error = $2,
          completed_at = NOW()
      WHERE id = $1 AND job_id = $3 AND status = 'running'
      RETURNING id
    `, [attemptId, message, jobId]);

    if (!failedAttempt.rowCount) {
      throw new Error('تعذر تحديث سجل محاولة الفشل.');
    }

    const failed = await client.query(`
      UPDATE project_ai_jobs
      SET status = 'failed',
          error = $2,
          updated_at = NOW()
      WHERE id = $1 AND status = 'running'
      RETURNING id
    `, [jobId, message]);

    if (!failed.rowCount) {
      throw new Error('تعذر تحديث حالة المهمة إلى failed.');
    }

    await client.query('COMMIT');
    return failed.rows[0];
  } catch (failure) {
    await client.query('ROLLBACK');
    throw failure;
  } finally {
    client.release();
  }
}

/* الوظائف القديمة محفوظة للتوافق مع الأجزاء الأخرى من النظام. */
async function markProjectAiJobRunning(jobId) {
  const result = await pool.query(`
    UPDATE project_ai_jobs
    SET status = 'running',
        started_at = NOW(),
        completed_at = NULL,
        updated_at = NOW(),
        error = NULL
    WHERE id = $1 AND status = 'queued'
    RETURNING *
  `, [jobId]);

  return result.rows[0] || null;
}

async function completeProjectAiJob(jobId, analysis) {
  const safeAnalysis = redactSensitiveData(analysis).value;
  const result = await pool.query(`
    UPDATE project_ai_jobs
    SET status = 'completed',
        analysis = $2::jsonb,
        error = NULL,
        completed_at = NOW(),
        updated_at = NOW()
    WHERE id = $1 AND status = 'running'
    RETURNING *
  `, [jobId, JSON.stringify(safeAnalysis)]);

  return result.rows[0] || null;
}

async function failProjectAiJob(jobId, error) {
  const safeMessage = safeErrorSummary(error, 'Project AI job failed');
  const result = await pool.query(`
    UPDATE project_ai_jobs
    SET status = 'failed',
        error = $2,
        updated_at = NOW()
    WHERE id = $1 AND status = 'running'
    RETURNING *
  `, [jobId, safeMessage]);

  return result.rows[0] || null;
}

// Deprecated compatibility hook. Durable AI workers own their leases and
// recover only after the configured lease timeout; the Telegram master must
// never bulk-fail a running design job during its own restart.
async function recoverInterruptedProjectAiJobs() {
  return 0;
}

async function acquireProjectPipelineLock(projectId) {
  const client = await pool.connect();

  try {
    const result = await client.query(`
      SELECT pg_try_advisory_lock(
        hashtext('boss-project-pipeline'),
        hashtext($1)
      ) AS locked
    `, [String(projectId)]);

    if (!result.rows[0].locked) {
      client.release();
      return null;
    }

    return client;
  } catch (error) {
    client.release();
    throw error;
  }
}

async function releaseProjectPipelineLock(client, projectId) {
  if (!client) return;

  try {
    await client.query(`
      SELECT pg_advisory_unlock(
        hashtext('boss-project-pipeline'),
        hashtext($1)
      )
    `, [String(projectId)]);
  } finally {
    client.release();
  }
}

module.exports = {
  initProjectAiJobsDatabase,
  enqueueApprovedProjectAnalysisJob,
  createProjectAiJob,
  getLatestCompletedProjectAiJob,
  getProjectAiJobAttempts,
  startProjectAiJobAttempt,
  completeProjectAiJobAttempt,
  failProjectAiJobAttempt,
  acquireProjectPipelineLock,
  releaseProjectPipelineLock,
  markProjectAiJobRunning,
  completeProjectAiJob,
  failProjectAiJob,
  recoverInterruptedProjectAiJobs
};
