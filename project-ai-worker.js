'use strict';

const { Pool } = require('pg');
const { analyzeProject } = require('./gemini-analyst');
const { designProject } = require('./ai-designer');
const { safeErrorSummary } = require('./lib/safe-error-summary');
const { redactSensitiveData } = require('./lib/secret-redaction');
const { requireApprovedCustomBuildPlan } = require('./orchestration-plan-guard');
const { createOrchestrationSpecFingerprint } = require('./approved-orchestration-plan');

function createProjectAnalysisWorker({
  pool,
  pollIntervalMs = 1500,
  maxAttempts = 3,
  logger = console,
  analyze = analyzeProject,
  design = designProject,
  notifyAdmin = defaultAdminNotifier,
  capabilityAdapter = null
}) {
  let stopped = false;
  let loopPromise = null;
  let lastRecoveryAt = 0;
  const leaseTimeoutSeconds = 120;
  const heartbeatIntervalMs = 30000;

  async function recoverExpiredJobs() {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stale = await client.query(`
        SELECT j.id, j.project_id, j.requested_by_admin, a.id AS attempt_id, a.attempt_no,
          (SELECT COUNT(*)::int FROM project_ai_job_attempts prior
           WHERE prior.job_id = j.id AND prior.retry_cycle = a.retry_cycle) AS attempt_in_cycle
        FROM project_ai_jobs j
        LEFT JOIN LATERAL (
          SELECT id, attempt_no, retry_cycle
          FROM project_ai_job_attempts
          WHERE job_id = j.id AND status = 'running'
          ORDER BY id DESC LIMIT 1
        ) a ON TRUE
        WHERE j.status = 'running'
          AND j.job_type IN ('analysis', 'design')
          AND j.started_at < NOW() - ($1::int * INTERVAL '1 second')
        ORDER BY j.started_at, j.id
        LIMIT 10
        FOR UPDATE OF j SKIP LOCKED
      `, [leaseTimeoutSeconds]);
      const exhausted = [];
      for (const item of stale.rows) {
        if (item.attempt_id) {
          await client.query(`
            UPDATE project_ai_job_attempts
            SET status = 'failed',
              error = 'انتهت مهلة ملكية العامل؛ أُعيدت المهمة للاستعادة.',
              completed_at = NOW()
            WHERE id = $1 AND status = 'running'
          `, [item.attempt_id]);
        }
        const retry = !item.attempt_id || Number(item.attempt_in_cycle || 0) < maxAttempts;
        if (!retry) exhausted.push(item);
        await client.query(`
          UPDATE project_ai_jobs
          SET status = $2, started_at = NULL,
            completed_at = CASE WHEN $2 = 'failed' THEN NOW() ELSE NULL END,
            error = 'انتهت مهلة العامل؛ ' || $3,
            updated_at = NOW()
          WHERE id = $1 AND status = 'running'
        `, [item.id, retry ? 'queued' : 'failed', retry ? 'ستُعاد المحاولة.' : 'استُنفدت المحاولات.']);
      }
      await client.query('COMMIT');
      for (const item of exhausted) {
        try {
          await notifyAdmin(item.requested_by_admin, '❌ توقفت مرحلة AI للمشروع #' + item.project_id + ' بعد انتهاء مهلة العامل واستنفاد المحاولات. أعد تشغيل التحليل بعد مراجعة السبب.');
        } catch (noticeError) {
          logger.error('[project-ai-worker] recovery notification failed:', safeErrorSummary(noticeError, 'Project AI recovery notification failed'));
        }
      }
      return stale.rowCount || 0;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function heartbeat(job) {
    const result = await pool.query(`
      UPDATE project_ai_jobs j
      SET started_at = NOW(), updated_at = NOW()
      WHERE j.id = $1 AND j.status = 'running'
        AND EXISTS (
          SELECT 1 FROM project_ai_job_attempts a
          WHERE a.id = $2 AND a.job_id = j.id
            AND a.status = 'running'
            AND a.retry_cycle = j.retry_cycle
            AND NOT EXISTS (
              SELECT 1 FROM project_ai_job_attempts newer
              WHERE newer.job_id = j.id AND newer.id > a.id
            )
        )
      RETURNING j.id
    `, [job.id, job.attempt_id]);
    return Boolean(result.rowCount);
  }

  async function claimOne() {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const selected = await client.query(`
        SELECT j.id, j.project_id, j.spec_version, j.requested_by_admin, j.retry_cycle, j.job_type
        FROM project_ai_jobs j
        JOIN client_projects p ON p.id = j.project_id
        JOIN LATERAL (
          SELECT version FROM project_specs
          WHERE project_id = p.id AND status = 'approved'
          ORDER BY version DESC LIMIT 1
        ) s ON s.version = j.spec_version
        WHERE j.job_type IN ('analysis', 'design')
          AND j.status = 'queued'
          AND (j.job_type = 'analysis' OR EXISTS (
            SELECT 1 FROM project_ai_jobs analyst
            WHERE analyst.project_id = j.project_id
              AND analyst.spec_version = j.spec_version
              AND analyst.job_type = 'analysis'
              AND analyst.status = 'completed'
              AND analyst.analysis->>'readiness' = 'ready_for_design'
          ))
          AND p.status = 'spec_approved'
        ORDER BY j.created_at, j.id
        LIMIT 1
        FOR UPDATE OF j SKIP LOCKED
      `);
      const job = selected.rows[0];
      if (!job) {
        await client.query('COMMIT');
        return null;
      }

      const count = await client.query(`
        SELECT COALESCE(MAX(attempt_no), 0) + 1 AS next_attempt,
          COUNT(*) FILTER (WHERE retry_cycle = $2)::int AS attempts_in_cycle
        FROM project_ai_job_attempts WHERE job_id = $1
      `, [job.id, job.retry_cycle]);
      const attemptNo = Number(count.rows[0].next_attempt);
      const attemptInCycle = Number(count.rows[0].attempts_in_cycle);
      if (attemptInCycle >= maxAttempts) {
        await client.query(`
          UPDATE project_ai_jobs SET status = 'failed',
            error = 'تم بلوغ الحد الأقصى لمحاولات المرحلة.',
            completed_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND status = 'queued'
        `, [job.id]);
        await client.query('COMMIT');
        try {
          await notifyAdmin(
            job.requested_by_admin,
            '⛔ لم تبدأ مرحلة ' + job.job_type + ' للمشروع #' + job.project_id +
            ' لأن عدد المحاولات المسجلة في هذه الدورة (' + attemptInCycle +
            ') بلغ الحد الأقصى (' + maxAttempts + '). راجع سجل المحاولات قبل طلب إعادة تشغيل جديدة.'
          );
        } catch (noticeError) {
          logger.error('[project-ai-worker] attempt-limit notification failed:', safeErrorSummary(noticeError, 'Project AI attempt-limit notification failed'));
        }
        return null;
      }

      const attempt = await client.query(`
        INSERT INTO project_ai_job_attempts (job_id, attempt_no, retry_cycle, status)
        VALUES ($1, $2, $3, 'running') RETURNING id, attempt_no
      `, [job.id, attemptNo, job.retry_cycle]);
      await client.query(`
        UPDATE project_ai_jobs SET status = 'running',
          started_at = NOW(), completed_at = NULL,
          error = NULL, updated_at = NOW()
        WHERE id = $1 AND status = 'queued'
      `, [job.id]);
      await client.query('COMMIT');
      return { ...job, attempt_id: attempt.rows[0].id, attempt_no: attemptNo, attempt_in_cycle: attemptInCycle + 1 };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function loadApprovedProject(job) {
    const result = await pool.query(`
      SELECT p.id AS project_id, p.name AS project_name, p.business_type,
        p.status, c.telegram_user_id, c.telegram_username, c.first_name,
        s.version AS spec_version, s.spec,
        (SELECT analyst.analysis FROM project_ai_jobs analyst
         WHERE analyst.project_id = p.id AND analyst.spec_version = s.version
           AND analyst.job_type = 'analysis' AND analyst.status = 'completed'
         ORDER BY analyst.id DESC LIMIT 1) AS analysis
      FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      JOIN project_specs s ON s.project_id = p.id AND s.status = 'approved'
      WHERE p.id = $1 AND p.status = 'spec_approved'
        AND s.version = $2
      LIMIT 1
    `, [job.project_id, job.spec_version]);
    return result.rows[0] || null;
  }

  async function finish(job, analysis) {
    // Re-apply redaction at the worker's durable persistence boundary.
    const safeAnalysis = redactSensitiveData(analysis).value;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(`
        SELECT p.status, s.version AS current_version
        FROM client_projects p
        LEFT JOIN LATERAL (
          SELECT version FROM project_specs
          WHERE project_id = p.id AND status = 'approved'
          ORDER BY version DESC LIMIT 1
        ) s ON TRUE
        WHERE p.id = $1 FOR UPDATE OF p
      `, [job.project_id]);
      const row = current.rows[0];
      // Keep the shared lock order consistent with lease recovery and failure:
      // project -> job -> attempt. This prevents a recovery/failure deadlock.
      const ownedJob = await client.query(`
        SELECT id FROM project_ai_jobs
        WHERE id = $1 AND status = 'running'
        FOR UPDATE
      `, [job.id]);
      if (!ownedJob.rowCount) {
        await client.query('ROLLBACK');
        return null;
      }
      const latestAttempt = await client.query(`
        SELECT id, status, retry_cycle
        FROM project_ai_job_attempts
        WHERE job_id = $1
        ORDER BY id DESC
        LIMIT 1
        FOR UPDATE
      `, [job.id]);
      const latest = latestAttempt.rows[0];
      if (!latest || String(latest.id) !== String(job.attempt_id) ||
          latest.status !== 'running' ||
          Number(latest.retry_cycle) !== Number(job.retry_cycle)) {
        await client.query('ROLLBACK');
        return null;
      }
      const valid = row && row.status === 'spec_approved'
        && Number(row.current_version) === Number(job.spec_version);

      if (!valid) {
        // Fence the job transition with this exact still-running attempt.
        // A worker whose lease was recovered cannot supersede a newer attempt.
        const supersededJob = await client.query(`
          UPDATE project_ai_jobs SET status = 'superseded',
            error = 'نتيجة قديمة؛ تغير إصدار المواصفات أثناء التحليل.',
            updated_at = NOW()
          WHERE id = $1 AND status = 'running'
            AND EXISTS (
              SELECT 1 FROM project_ai_job_attempts a
              WHERE a.id = $2 AND a.job_id = project_ai_jobs.id
                AND a.status = 'running'
            )
          RETURNING id
        `, [job.id, job.attempt_id]);
        if (!supersededJob.rowCount) {
          await client.query('ROLLBACK');
          return null;
        }
        const supersededAttempt = await client.query(`
          UPDATE project_ai_job_attempts
          SET status = 'superseded',
            error = 'تغير إصدار المواصفات أثناء التحليل.',
            completed_at = NOW()
          WHERE id = $1 AND job_id = $2 AND status = 'running'
          RETURNING id
        `, [job.attempt_id, job.id]);
        if (!supersededAttempt.rowCount) throw new Error('محاولة التحليل لم تعد مملوكة لهذا العامل.');
        await client.query('COMMIT');
        return false;
      }

      const attempt = await client.query(`
        UPDATE project_ai_job_attempts SET status = 'completed',
          result = $2::jsonb, error = NULL, completed_at = NOW()
        WHERE id = $1 AND job_id = $3 AND status = 'running'
        RETURNING id
      `, [job.attempt_id, JSON.stringify(safeAnalysis), job.id]);
      if (!attempt.rowCount) throw new Error('محاولة التحليل لم تعد مملوكة لهذا العامل.');

      const saved = await client.query(`
        UPDATE project_ai_jobs SET status = 'completed',
          analysis = $2::jsonb, error = NULL,
          completed_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND status = 'running'
          AND spec_version = $3
          AND EXISTS (
            SELECT 1 FROM project_ai_job_attempts a
            WHERE a.id = $4 AND a.job_id = project_ai_jobs.id
              AND a.status = 'completed'
          )
        RETURNING id
      `, [job.id, JSON.stringify(safeAnalysis), job.spec_version, job.attempt_id]);
      if (!saved.rowCount) throw new Error('تعذر تثبيت نتيجة التحليل.');
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function fail(job, error, { retryable = true } = {}) {
    const message = safeErrorSummary(error, 'Project AI job failed');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Lock the job before its attempt, matching recovery and finish paths.
      const ownedJob = await client.query(`
        SELECT id FROM project_ai_jobs
        WHERE id = $1 AND status = 'running'
        FOR UPDATE
      `, [job.id]);
      if (!ownedJob.rowCount) {
        await client.query('ROLLBACK');
        return false;
      }
      const latestAttempt = await client.query(`
        SELECT id, status, retry_cycle
        FROM project_ai_job_attempts
        WHERE job_id = $1
        ORDER BY id DESC
        LIMIT 1
        FOR UPDATE
      `, [job.id]);
      const latest = latestAttempt.rows[0];
      if (!latest || String(latest.id) !== String(job.attempt_id) ||
          latest.status !== 'running' ||
          Number(latest.retry_cycle) !== Number(job.retry_cycle)) {
        await client.query('ROLLBACK');
        return false;
      }
      const failedAttempt = await client.query(`
        UPDATE project_ai_job_attempts SET status = 'failed',
          error = $2, completed_at = NOW()
        WHERE id = $1 AND job_id = $3 AND status = 'running'
        RETURNING id
      `, [job.attempt_id, message, job.id]);
      if (!failedAttempt.rowCount) {
        await client.query('ROLLBACK');
        return false;
      }
      const shouldRetry = retryable && Number(job.attempt_in_cycle) < maxAttempts;
      const terminalStatus = ['AI_BUDGET_EXCEEDED', 'AI_BUDGET_PRICING_REQUIRED', 'AI_BUDGET_PRICING_INVALID',
        'AI_BUDGET_USAGE_UNRESOLVED', 'AI_USAGE_ACCOUNTING_FAILED',
        'AI_USAGE_PROJECT_NOT_FOUND'].includes(error?.code) ? 'failed' : 'superseded';
      await client.query(`
        UPDATE project_ai_jobs SET status = $2,
          error = $3, started_at = NULL,
          completed_at = CASE WHEN $2 = 'failed' THEN NOW() ELSE NULL END,
          updated_at = NOW()
        WHERE id = $1 AND status = 'running'
      `, [job.id, shouldRetry ? 'queued' : (retryable ? 'failed' : terminalStatus), message]);
      await client.query('COMMIT');
      return true;
    } catch (failure) {
      await client.query('ROLLBACK');
      throw failure;
    } finally {
      client.release();
    }
  }

  async function processOne() {
    if (Date.now() - lastRecoveryAt >= heartbeatIntervalMs) {
      await recoverExpiredJobs();
      lastRecoveryAt = Date.now();
    }
    const job = await claimOne();
    if (!job) return false;
    const heartbeatTimer = setInterval(() => {
      heartbeat(job).catch(error => logger.error('[project-ai-worker] heartbeat failed:', safeErrorSummary(error, 'Project AI heartbeat failed')));
    }, heartbeatIntervalMs);
    try {
      const project = await loadApprovedProject(job);
      if (!project) {
        const superseded = await fail(job, new Error('المواصفات لم تعد النسخة المعتمدة الحالية.'), { retryable: false });
        if (superseded) {
          try {
            await notifyAdmin(job.requested_by_admin, '⏭️ لم تبدأ مرحلة ' + job.job_type + ' للمشروع #' + job.project_id + ' لأن المواصفات v' + job.spec_version + ' لم تعد النسخة المعتمدة. أعد التحليل من أحدث إصدار.');
          } catch (noticeError) {
            logger.error('[project-ai-worker] superseded notification failed:', safeErrorSummary(noticeError, 'Project AI superseded notification failed'));
          }
        }
        return true;
      }
      if (job.job_type === 'design') {
        // Validate the approval fingerprint against the exact persisted spec before
        // sanitizing legacy values for provider input.
        requireApprovedCustomBuildPlan(project.analysis?.orchestrationPlan, 'AI DESIGNER', createOrchestrationSpecFingerprint(project.spec));
      }
      // Older approved specs and stored analyst output may predate intake redaction.
      // Never send those legacy values to an AI provider or back to admin notifications.
      const safeProject = redactSensitiveData(project).value;
      const rawResult = job.job_type === 'design'
        ? await design({ project: safeProject, analysis: safeProject.analysis })
        : await analyze({
          project: safeProject,
          ...(capabilityAdapter ? { orchestrationOptions: { capabilityAdapter } } : {})
        });
      const safeResult = redactSensitiveData(rawResult).value;
      const accepted = await finish(job, safeResult);
      logger.info('[project-ai-worker] job ' + job.id + (accepted ? ' completed' : ' superseded'));
      if (accepted !== null) {
        try {
          await notifyAdmin(
            job.requested_by_admin,
            accepted
              ? (job.job_type === 'design' ? formatDesignNotice(job, safeResult) : formatAnalysisNotice(job, safeResult))
              : '⏭️ تم إهمال نتيجة مرحلة ' + job.job_type + ' للمشروع #' + job.project_id + ' لأنها تخص المواصفات v' + job.spec_version + ' التي لم تعد النسخة المعتمدة. أعد التحليل من أحدث إصدار.',
            accepted ? (job.job_type === 'design' ? buildDesignReplyMarkup(job) : buildAnalysisReplyMarkup(job, safeResult)) : null
          );
        } catch (noticeError) {
          logger.error('[project-ai-worker] completion notification failed:', safeErrorSummary(noticeError, 'Project AI completion notification failed'));
        }
      }
    } catch (error) {
      logger.error('[project-ai-worker] job ' + job.id + ' failed:', safeErrorSummary(error, 'Project AI job failed'));
      try {
        const terminalCodes = new Set([
          'ORCHESTRATION_PLAN_REQUIRED',
          'AI_BUDGET_EXCEEDED',
          'AI_BUDGET_PRICING_REQUIRED',
          'AI_BUDGET_PRICING_INVALID',
          'AI_BUDGET_USAGE_UNRESOLVED',
          'AI_USAGE_ACCOUNTING_FAILED',
          'AI_USAGE_PROJECT_NOT_FOUND'
        ]);
        const retryable = !terminalCodes.has(error?.code);
        const saved = await fail(job, error, { retryable });
        if (saved && !retryable) {
          try {
            const notice = error?.code === 'ORCHESTRATION_PLAN_REQUIRED'
              ? '⛔ لم يبدأ AI DESIGNER للمشروع #' + job.project_id +
                ' لأن خطة العقل المركزي غير صالحة أو غير معتمدة. أعد تحليل واعتماد المواصفات الحالية قبل إعادة المحاولة.'
              : '⛔ توقفت مرحلة AI للمشروع #' + job.project_id +
                ' لحماية ميزانية المصنع أو لأن تسجيل التكلفة غير موثوق. لم تُرسل محاولة مزود جديدة؛ راجع إعداد الأسعار وسجل الاستهلاك قبل إعادة التشغيل.';
            await notifyAdmin(job.requested_by_admin, notice);
          } catch (noticeError) {
            logger.error('[project-ai-worker] terminal AI job notification failed:', safeErrorSummary(noticeError, 'Terminal AI job notification failed'));
          }
        }
        if (saved && retryable && Number(job.attempt_in_cycle) >= maxAttempts) {
          try {
            await notifyAdmin(job.requested_by_admin, '❌ فشلت مرحلة ' + job.job_type + ' للمشروع #' + job.project_id + ' بعد ' + job.attempt_in_cycle + ' محاولات. السبب: تعذر التنفيذ بأمان؛ راجع سجل التشغيل.');
          } catch (noticeError) {
            logger.error('[project-ai-worker] failure notification failed:', safeErrorSummary(noticeError, 'Project AI failure notification failed'));
          }
        }
      } catch (saveError) { logger.error('[project-ai-worker] failed to persist error:', safeErrorSummary(saveError, 'Project AI failure persistence failed')); }
    } finally {
      clearInterval(heartbeatTimer);
    }
    return true;
  }

  async function waitForSchema() {
    let reportedWaiting = false;
    while (!stopped) {
      let readiness;
      try {
        readiness = await pool.query(`
          SELECT
            to_regclass('project_ai_jobs') IS NOT NULL AS jobs_ready,
            to_regclass('project_ai_job_attempts') IS NOT NULL AS attempts_ready
        `);
      } catch (error) {
        logger.error('[project-ai-worker] database readiness check failed:', safeErrorSummary(error, 'Project AI database readiness check failed'));
        await new Promise(resolve => setTimeout(resolve, Math.min(pollIntervalMs, 1000)));
        continue;
      }
      if (readiness.rows[0]?.jobs_ready && readiness.rows[0]?.attempts_ready) {
        // The Telegram project bootstrap owns table creation. The worker waits
        // for that bootstrap instead of failing the entire worker process when
        // services start in a different order.
        return true;
      }
      if (!reportedWaiting) {
        logger.info('[project-ai-worker] waiting for project database bootstrap');
        reportedWaiting = true;
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(pollIntervalMs, 1000)));
    }
    return false;
  }

  async function run() {
    if (!await waitForSchema()) return;
    while (!stopped) {
      try {
        const processed = await processOne();
        if (!processed && !stopped) {
          await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
        }
      } catch (error) {
        logger.error('[project-ai-worker] poll failed:', safeErrorSummary(error, 'Project AI worker poll failed'));
        if (!stopped) await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
      }
    }
  }

  return {
    start() {
      if (!loopPromise) loopPromise = run();
      return loopPromise;
    },
    processOne,
    async stop() {
      stopped = true;
      if (loopPromise) await loopPromise;
    }
  };
}

function buildAnalysisReplyMarkup(job, analysis) {
  if (analysis.readiness === 'ready_for_design') {
    return {
      reply_markup: {
        inline_keyboard: [[{
          text: '🎨 بدء AI DESIGNER',
          callback_data: 'project:design:' + job.project_id
        }]]
      }
    };
  }
  const questions = analysis.structured?.blockingQuestions || [];
  if (!questions.length) return null;
  return {
    reply_markup: {
      // Only expose the next blocking question. The customer answers it,
      // the new spec is re-analysed, and the next question is then selected.
      inline_keyboard: [[{
        text: '✍️ إرسال السؤال التالي للعميل',
        callback_data: 'project:clarify:' + job.project_id + ':' + job.spec_version + ':0'
      }]]
    }
  };
}

function formatAnalysisNotice(job, analysis) {
  const heading = '✅ اكتمل تحليل المشروع #' + job.project_id + '\n' +
    'نسخة المواصفات: v' + job.spec_version + '\n' +
    'الجاهزية: ' + (analysis.readiness || 'غير محددة') + '\n\n';
  const body = String(analysis.text || JSON.stringify(analysis)).slice(0, 12000);
  const questions = analysis.structured?.blockingQuestions || [];
  const suffix = questions.length
    ? '\n\nأسئلة تحتاج متابعة العميل: ' + questions.map((q, i) => (i + 1) + '. ' + q.question).join('\n').slice(0, 2500)
    : '';
  return heading + body + suffix;
}

async function defaultAdminNotifier(adminTelegramId, message, extra = null) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !adminTelegramId || typeof fetch !== 'function') {
    throw new Error('تعذر إرسال إشعار المشرف: إعدادات Telegram غير متاحة.');
  }
  const content = String(message);
  for (let offset = 0; offset < content.length || offset === 0; offset += 3900) {
    const response = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: String(adminTelegramId),
        text: content.slice(offset, offset + 3900),
        ...(offset + 3900 >= content.length && extra ? extra : {})
      })
    });
    if (!response.ok) throw new Error('Telegram notification failed with HTTP ' + response.status);
    const payload = await response.json();
    if (!payload.ok) throw new Error('Telegram notification was rejected.');
    if (!content.length) break;
  }
}

async function main() {
  const databaseUrl = require('./database-config').getDatabaseUrl(process.env);
  if (process.env.DATABASE_SSL !== undefined &&
      !['require', 'disable'].includes(process.env.DATABASE_SSL)) {
    throw new Error('DATABASE_SSL must be either require or disable');
  }
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: process.env.DATABASE_SSL === 'disable' ? false : true,
    max: 2,
    connectionTimeoutMillis: 10000
  });
  const worker = createProjectAnalysisWorker({ pool });
  const shutdown = async () => {
    await worker.stop();
    await pool.end();
  };
  process.once('SIGINT', () => shutdown().catch(error => {
    console.error(safeErrorSummary(error, 'Project AI worker shutdown failed')); process.exitCode = 1;
  }));
  process.once('SIGTERM', () => shutdown().catch(error => {
    console.error(safeErrorSummary(error, 'Project AI worker shutdown failed')); process.exitCode = 1;
  }));
  console.log('[project-ai-worker] started');
  await worker.start();
}

if (require.main === module) {
  require('dotenv').config();
  main().catch(error => {
    console.error('[project-ai-worker] startup failed:', safeErrorSummary(error, 'Project AI worker startup failed'));
    process.exitCode = 1;
  });
}

function buildDesignReplyMarkup(job) {
  return {
    reply_markup: {
      inline_keyboard: [[{
        text: '📋 مراجعة واعتماد التصميم',
        callback_data: 'project:design:review:' + job.project_id + ':' + job.id
      }]]
    }
  };
}

function formatDesignNotice(job, design) {
  return '🎨 اكتمل AI DESIGNER للمشروع #' + job.project_id + '\n' +
    'نسخة المواصفات: v' + job.spec_version + '\n' +
    'النموذج: ' + (design.model || 'غير محدد') + '\n\n' +
    String(design.text || JSON.stringify(design)).slice(0, 12000) +
    '\n\nراجع وثيقة التصميم واعتمد نقاط البناء والتصميم قبل إتاحة التنفيذ الكامل.';
}

module.exports = { createProjectAnalysisWorker, formatAnalysisNotice, buildAnalysisReplyMarkup, formatDesignNotice, buildDesignReplyMarkup };
