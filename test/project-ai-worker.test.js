'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createProjectAnalysisWorker, buildAnalysisReplyMarkup } = require('../project-ai-worker');
const { createOrchestrationSpecFingerprint } = require('../approved-orchestration-plan');

function createWorkerPool({ currentVersion = 4, queuedJob = true, expiredJobs = [], nextAttempt = 1, cycleAttempts = 0, lostAttempt = false, jobType = 'analysis', spec = { requirements: [] }, analysis = { readiness: 'ready_for_design', text: 'approved analysis' } } = {}) {
  const statements = [];
  const writes = [];
  const client = {
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, ' ').trim();
      statements.push(q);
      if (q.startsWith('UPDATE project_ai_jobs SET status =')) writes.push({ q, params });
      if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK') return { rowCount: 0, rows: [] };
      if (q.startsWith('SELECT j.id, j.project_id, j.requested_by_admin')) return { rowCount: expiredJobs.length, rows: expiredJobs };
      if (q.startsWith('SELECT j.id, j.project_id')) {
        return queuedJob
          ? { rowCount: 1, rows: [{ id: 12, project_id: 31, spec_version: 4, requested_by_admin: '7001', retry_cycle: 1, job_type: jobType }] }
          : { rowCount: 0, rows: [] };
      }
      if (q.startsWith('SELECT COALESCE(MAX(attempt_no)')) return { rowCount: 1, rows: [{ next_attempt: nextAttempt, attempts_in_cycle: cycleAttempts }] };
      if (q.startsWith('INSERT INTO project_ai_job_attempts')) return { rowCount: 1, rows: [{ id: 90, attempt_no: 1 }] };
      if (q.startsWith('SELECT id FROM project_ai_jobs')) {
        return { rowCount: 1, rows: [{ id: 12 }] };
      }
      if (q.startsWith('SELECT id, status, retry_cycle FROM project_ai_job_attempts')) {
        return {
          rowCount: 1,
          rows: [{ id: lostAttempt ? 91 : 90, status: 'running', retry_cycle: 1 }]
        };
      }
      if (q.startsWith('SELECT p.status, s.version AS current_version')) {
        return { rowCount: 1, rows: [{ status: 'spec_approved', current_version: currentVersion }] };
      }
      if (q.startsWith('UPDATE project_ai_job_attempts SET status = \'failed\'')) return { rowCount: 1, rows: [{ id: 90 }] };
      if (q.startsWith('UPDATE project_ai_job_attempts SET status = \'completed\'')) return { rowCount: 1, rows: [{ id: 90 }] };
      if (q.startsWith('UPDATE project_ai_jobs SET status = \'completed\'')) return { rowCount: 1, rows: [{ id: 12 }] };
      if (q.startsWith('UPDATE project_ai_jobs SET status = \'superseded\'')) return { rowCount: lostAttempt ? 0 : 1, rows: lostAttempt ? [] : [{ id: 12 }] };
      if (q.startsWith('UPDATE project_ai_job_attempts SET status = \'superseded\'')) return { rowCount: 1, rows: [{ id: 90 }] };
      if (q.startsWith('UPDATE project_ai_jobs SET status =')) return { rowCount: 1, rows: [{ id: 12 }] };
      throw new Error('Unexpected client SQL: ' + q);
    },
    release() {}
  };
  return {
    statements,
    writes,
    pool: {
      async connect() { return client; },
      async query(sql, params = []) {
        const q = sql.replace(/\s+/g, ' ').trim();
        statements.push(q);
        if (q.startsWith('SELECT p.id AS project_id')) {
          return { rowCount: 1, rows: [{
            project_id: 31, project_name: 'Demo', business_type: 'store',
            status: 'spec_approved', telegram_user_id: '9001',
            telegram_username: null, first_name: 'Client',
            spec_version: 4, spec,
            analysis
          }] };
        }
        throw new Error('Unexpected pool SQL: ' + q);
      }
    }
  };
}

test('claims and completes one analysis job using the current approved spec', async () => {
  const { pool, statements } = createWorkerPool();
  let analyzed = 0;
  const notices = [];
  const worker = createProjectAnalysisWorker({
    pool,
    analyze: async ({ project }) => {
      analyzed += 1;
      assert.equal(project.project_id, 31);
      return { summary: 'ok', readiness: 'ready_for_design', text: 'Report' };
    },
    logger: { info() {}, error() {} },
    notifyAdmin: async (adminId, message, extra) => notices.push({ adminId, message, extra })
  });
  assert.equal(await worker.processOne(), true);
  assert.equal(analyzed, 1);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].adminId, '7001');
  assert.match(notices[0].message, /اكتمل تحليل المشروع/);
  assert.equal(notices[0].extra.reply_markup.inline_keyboard[0][0].callback_data, 'project:design:31');
  assert.ok(statements.some(q => /LIMIT 1 FOR UPDATE OF j SKIP LOCKED/.test(q)));
  assert.ok(statements.some(q => q.startsWith("UPDATE project_ai_jobs SET status = 'completed'")));
});


test('redacts legacy approved specs before AI providers and sanitizes provider results before persistence and notification', async () => {
  const legacySpec = {
    requirements: ['normal requirement'],
    apiKey: 'sk_test_12345678901234567890',
    note: 'Bearer legacy.secret.value'
  };
  const { pool, writes } = createWorkerPool({ spec: legacySpec });
  const notices = [];
  let providerProject;
  const worker = createProjectAnalysisWorker({
    pool,
    analyze: async ({ project }) => {
      providerProject = project;
      assert.equal(project.spec.apiKey, '[REDACTED]');
      assert.equal(project.spec.note, 'Bearer [REDACTED]');
      return {
        readiness: 'ready_for_design',
        text: 'Provider echoed sk_live_12345678901234567890',
        credentials: { password: 'provider-returned-secret' }
      };
    },
    logger: { info() {}, error() {} },
    notifyAdmin: async (adminId, message) => notices.push({ adminId, message })
  });
  assert.equal(await worker.processOne(), true);
  assert.ok(providerProject);
  assert.doesNotMatch(JSON.stringify(writes), /sk_live_|provider-returned-secret/);
  assert.doesNotMatch(JSON.stringify(notices), /sk_live_|provider-returned-secret/);
  const completed = writes.find(write => write.q.startsWith("UPDATE project_ai_jobs SET status = 'completed'"));
  assert.ok(completed);
  assert.equal(JSON.parse(completed.params[1]).credentials, '[REDACTED]');
});

test('passes the shared runtime capability adapter to ANALYST', async () => {
  const { pool } = createWorkerPool();
  const capabilityAdapter = { listCapabilities: () => [], planSelection: () => ({ selected: [], blocked: [], unknown: [] }) };
  let receivedAdapter;
  const worker = createProjectAnalysisWorker({
    pool, capabilityAdapter,
    analyze: async ({ orchestrationOptions }) => {
      receivedAdapter = orchestrationOptions.capabilityAdapter;
      return { readiness: 'ready_for_design', text: 'Report', orchestrationPlan: { mode: 'dry_run', dispatchAllowed: false, sideEffects: [] } };
    },
    logger: { info() {}, error() {} }, notifyAdmin: async () => {}
  });
  assert.equal(await worker.processOne(), true);
  assert.equal(receivedAdapter, capabilityAdapter);
});

test('claims and completes AI DESIGNER asynchronously after a ready analyst result', async () => {
  const savedAssessment = { mode: 'dry_run', route: 'existing_custom_project_pipeline', approvalState: 'customer_approved', requiresCustomerApproval: false, dispatchAllowed: false, sideEffects: [], missingRequirements: [], sourceFingerprint: createOrchestrationSpecFingerprint({ requirements: [] }), blockedCapabilities: ['product.store.browse_products'] };
  const designSpec = { requirements: [], apiKey: 'sk_test_12345678901234567890' };
  savedAssessment.sourceFingerprint = createOrchestrationSpecFingerprint(designSpec);
  const { pool, statements } = createWorkerPool({ jobType: 'design', spec: designSpec, analysis: { readiness: 'ready_for_design', orchestrationPlan: savedAssessment } });
  const notices = [];
  let designed = 0;
  const worker = createProjectAnalysisWorker({
    pool,
    analyze: async () => { throw new Error('analysis must not run for a design job'); },
    design: async ({ project, analysis }) => {
      designed += 1;
      assert.equal(project.project_id, 31);
      assert.equal(project.spec.apiKey, '[REDACTED]');
      assert.equal(analysis.readiness, 'ready_for_design');
      assert.deepEqual(analysis.orchestrationPlan, savedAssessment);
      return { text: 'Design document', model: 'test-model', artifact: { specVersion: 4 } };
    },
    logger: { info() {}, error() {} },
    notifyAdmin: async (adminId, message, extra) => notices.push({ adminId, message, extra })
  });
  assert.equal(await worker.processOne(), true);
  assert.equal(designed, 1);
  assert.match(notices[0].message, /اكتمل AI DESIGNER/);
  assert.equal(
    notices[0].extra.reply_markup.inline_keyboard[0][0].callback_data,
    'project:design:review:31:12'
  );
  const claim = statements.find(q => q.startsWith('SELECT j.id, j.project_id, j.spec_version'));
  assert.match(claim, /j.job_type IN \('analysis', 'design'\)/);
  assert.match(claim, /analyst.analysis->>'readiness' = 'ready_for_design'/);
});

test('rejects a design job with missing or unsafe central plan without invoking AI DESIGNER', async () => {
  const invalidPlan = { mode: 'dry_run', dispatchAllowed: false, sideEffects: [] };
  const { pool, writes } = createWorkerPool({
    jobType: 'design',
    analysis: { readiness: 'ready_for_design', orchestrationPlan: invalidPlan }
  });
  const notices = [];
  let designed = 0;
  const worker = createProjectAnalysisWorker({
    pool,
    design: async () => { designed += 1; return {}; },
    logger: { info() {}, error() {} },
    notifyAdmin: async (adminId, message) => notices.push({ adminId, message })
  });

  assert.equal(await worker.processOne(), true);
  assert.equal(designed, 0);
  assert.ok(writes.some(write =>
    write.q.startsWith('UPDATE project_ai_jobs SET status = $2') &&
    write.params[1] === 'superseded'
  ));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].adminId, '7001');
  assert.match(notices[0].message, /خطة العقل المركزي غير صالحة/);
});

test('marks an analysis superseded when the approved spec changes before commit', async () => {
  const { pool, statements } = createWorkerPool({ currentVersion: 5 });
  const worker = createProjectAnalysisWorker({
    pool,
    analyze: async () => ({ summary: 'old result' }),
    logger: { info() {}, error() {} },
    notifyAdmin: async () => {}
  });
  assert.equal(await worker.processOne(), true);
  assert.ok(statements.some(q => q.startsWith("UPDATE project_ai_jobs SET status = 'superseded'")));
  assert.equal(statements.some(q => q.startsWith("UPDATE project_ai_jobs SET status = 'completed'")), false);
});


test('redacts provider-controlled errors from AI job persistence and worker logs', async () => {
  const { pool, writes } = createWorkerPool();
  const logs = [];
  const failure = new Error('provider token SECRET_VALUE must never be persisted');
  const worker = createProjectAnalysisWorker({
    pool,
    analyze: async () => { throw failure; },
    logger: { info() {}, error(...args) { logs.push(args); } },
    notifyAdmin: async () => {}
  });
  assert.equal(await worker.processOne(), true);
  assert.ok(writes.some(write => write.q.startsWith('UPDATE project_ai_jobs SET status = $2') && write.params[1] === 'queued'));
  assert.doesNotMatch(JSON.stringify(writes), /SECRET_VALUE/);
  assert.doesNotMatch(JSON.stringify(logs), /SECRET_VALUE/);
  assert.match(JSON.stringify(writes), /Project AI job failed/);
});



test('AI retry exhaustion notifies the owner without exposing provider error text', async () => {
  const { pool, writes } = createWorkerPool({ nextAttempt: 3, cycleAttempts: 2 });
  const notices = [];
  const logs = [];
  const failure = new Error('provider token SECRET_VALUE authorization Bearer abc123');
  const worker = createProjectAnalysisWorker({
    pool,
    maxAttempts: 3,
    analyze: async () => { throw failure; },
    logger: { info() {}, error(...args) { logs.push(args); } },
    notifyAdmin: async (adminId, message) => notices.push({ adminId, message })
  });
  assert.equal(await worker.processOne(), true);
  assert.doesNotMatch(JSON.stringify(writes), /SECRET_VALUE|abc123/);
  assert.doesNotMatch(JSON.stringify(logs), /SECRET_VALUE|abc123/);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].adminId, '7001');
  assert.doesNotMatch(notices[0].message, /SECRET_VALUE|abc123/);
  assert.match(notices[0].message, /راجع سجل التشغيل/);
});

test('recovers an expired final attempt and alerts its administrator', async () => {
  const { pool, statements, writes } = createWorkerPool({
    queuedJob: false,
    expiredJobs: [{ id: 88, project_id: 45, requested_by_admin: '7002', attempt_id: 99, attempt_no: 3, attempt_in_cycle: 3 }]
  });
  const notices = [];
  const worker = createProjectAnalysisWorker({
    pool,
    analyze: async () => { throw new Error('must not run'); },
    logger: { info() {}, error() {} },
    notifyAdmin: async (adminId, message) => notices.push({ adminId, message })
  });
  assert.equal(await worker.processOne(), false);
  assert.ok(statements.some(q => q.startsWith("UPDATE project_ai_job_attempts SET status = 'failed'")));
  assert.ok(writes.some(write => write.q.startsWith('UPDATE project_ai_jobs SET status = $2') && write.params[1] === 'failed'));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].adminId, '7002');
  assert.match(notices[0].message, /استنفاد المحاولات/);
});


test('offers customer clarification actions for blocking analyst questions', () => {
  const markup = buildAnalysisReplyMarkup(
    { project_id: 31, spec_version: 6 },
    { readiness: 'needs_clarification', structured: { blockingQuestions: [
      { question: 'هل يوجد توصيل؟' },
      { question: 'ما أوقات العمل؟' }
    ] } }
  );
  assert.equal(markup.reply_markup.inline_keyboard.length, 1);
  assert.equal(markup.reply_markup.inline_keyboard[0][0].callback_data, 'project:clarify:31:6:0');
  assert.match(markup.reply_markup.inline_keyboard[0][0].text, /السؤال التالي/);
});


test('alerts the administrator when the analyst retry budget is exhausted in the current cycle', async () => {
  const { pool, statements } = createWorkerPool({ nextAttempt: 4, cycleAttempts: 3 });
  const notices = [];
  let analyzed = 0;
  const worker = createProjectAnalysisWorker({
    pool,
    maxAttempts: 3,
    analyze: async () => { analyzed += 1; return {}; },
    logger: { info() {}, error() {} },
    notifyAdmin: async (adminId, message) => notices.push({ adminId, message })
  });
  assert.equal(await worker.processOne(), false);
  assert.equal(analyzed, 0);
  assert.ok(statements.some(q => q.startsWith("UPDATE project_ai_jobs SET status = 'failed'")));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].adminId, '7001');
  assert.match(notices[0].message, /بلغ الحد الأقصى/);
});



test('a manually requeued job starts a fresh retry cycle without deleting historical attempts', async () => {
  const { pool, statements } = createWorkerPool({ nextAttempt: 4, cycleAttempts: 0 });
  let analyzed = 0;
  const worker = createProjectAnalysisWorker({
    pool,
    maxAttempts: 3,
    analyze: async () => { analyzed += 1; return { summary: 'retry cycle accepted' }; },
    logger: { info() {}, error() {} },
    notifyAdmin: async () => {}
  });
  assert.equal(await worker.processOne(), true);
  assert.equal(analyzed, 1);
  const insert = statements.find(q => q.startsWith('INSERT INTO project_ai_job_attempts'));
  assert.match(insert, /retry_cycle/);
});

test('a recovered analyst attempt cannot supersede the newer attempt when the spec changed', async () => {
  const { pool, statements } = createWorkerPool({ currentVersion: 5, lostAttempt: true });
  const notices = [];
  const worker = createProjectAnalysisWorker({
    pool,
    analyze: async () => ({ summary: 'stale result' }),
    logger: { info() {}, error() {} },
    notifyAdmin: async (...args) => notices.push(args)
  });
  assert.equal(await worker.processOne(), true);
  assert.equal(statements.some(q => q.startsWith("UPDATE project_ai_jobs SET status = 'superseded'")), false,
    'a stale worker must be rejected before attempting any terminal transition');
  assert.ok(statements.includes('ROLLBACK'));
  assert.equal(statements.some(q => q.startsWith("UPDATE project_ai_job_attempts SET status = 'superseded'")), false);
  assert.equal(notices.length, 0, 'a worker that lost its lease must not send a stale completion notice');
});

test('expired-job recovery scans both durable analysis and design jobs', async () => {
  const { pool, statements } = createWorkerPool({ queuedJob: false });
  const worker = createProjectAnalysisWorker({
    pool,
    analyze: async () => ({}),
    logger: { info() {}, error() {} },
    notifyAdmin: async () => {}
  });
  await worker.processOne();
  const recovery = statements.find(q => q.startsWith('SELECT j.id, j.project_id, j.requested_by_admin'));
  assert.match(recovery, /j\.job_type IN \('analysis', 'design'\)/);
});

test('worker waits for project AI tables without performing schema mutations', async () => {
  let schemaReady = false;
  let readinessChecks = 0;
  let worker;
  const statements = [];
  const pool = {
    async query(sql) {
      const query = sql.replace(/\\s+/g, ' ').trim();
      statements.push(query);
      if (query.includes("to_regclass('project_ai_jobs')")) {
        readinessChecks += 1;
        if (readinessChecks >= 2) {
          schemaReady = true;
          queueMicrotask(() => worker.stop());
        }
        return { rowCount: 1, rows: [{ jobs_ready: schemaReady, attempts_ready: schemaReady }] };
      }
      throw new Error('Unexpected pool SQL: ' + query);
    }
  };
  worker = createProjectAnalysisWorker({
    pool,
    pollIntervalMs: 5,
    logger: { info() {}, error() {} },
    notifyAdmin: async () => {}
  });

  await worker.start();

  assert.ok(readinessChecks >= 2);
  assert.equal(statements.some(query => /^ALTER TABLE project_ai_/.test(query)), false);
});
