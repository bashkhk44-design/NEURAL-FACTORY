'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'project-ai-jobs.js'), 'utf8');
const migration = fs.readFileSync(
  path.join(__dirname, '..', 'migrations', '20261124_project_ai_job_retry_cycles.sql'),
  'utf8'
);
const runner = fs.readFileSync(path.join(__dirname, '..', 'migrations', 'runner.js'), 'utf8');
const master = fs.readFileSync(path.join(__dirname, '..', 'telegram-master.js'), 'utf8');

test('AI job completion locks the running job before checking the latest running attempt', () => {
  const start = source.indexOf('async function completeProjectAiJobAttempt');
  const end = source.indexOf('async function failProjectAiJobAttempt', start);
  const body = source.slice(start, end);
  const jobLock = body.search(/SELECT id\s+FROM project_ai_jobs\s+WHERE id = \$1 AND status = 'running'\s+FOR UPDATE/);
  const attemptLock = body.search(/SELECT id, status\s+FROM project_ai_job_attempts/);
  const attemptMutation = body.search(/UPDATE project_ai_job_attempts/);
  assert.ok(jobLock >= 0, 'completion must lock the live job row');
  assert.ok(attemptLock > jobLock, 'completion must check the latest attempt after locking the job');
  assert.ok(attemptMutation > attemptLock, 'completion must not mutate an attempt before proving ownership');
  assert.match(body, /String\(latestAttempt\.rows\[0\]\.id\) !== String\(attemptId\)/);
});

test('AI job failure uses the same job-then-attempt lock order and ownership fence', () => {
  const start = source.indexOf('async function failProjectAiJobAttempt');
  const end = source.indexOf('/* الوظائف القديمة', start);
  const body = source.slice(start, end);
  const jobLock = body.search(/SELECT id\s+FROM project_ai_jobs\s+WHERE id = \$1 AND status = 'running'\s+FOR UPDATE/);
  const attemptLock = body.search(/SELECT id, status\s+FROM project_ai_job_attempts/);
  const attemptMutation = body.search(/UPDATE project_ai_job_attempts/);
  assert.ok(jobLock >= 0);
  assert.ok(attemptLock > jobLock);
  assert.ok(attemptMutation > attemptLock);
  assert.match(body, /latestAttempt\.rows\[0\]\.status !== 'running'/);
});

test('master restart cannot bulk-fail jobs still owned by durable workers', () => {
  const start = source.indexOf('async function recoverInterruptedProjectAiJobs');
  const end = source.indexOf('async function acquireProjectPipelineLock', start);
  const body = source.slice(start, end);
  assert.match(body, /return 0;/);
  assert.doesNotMatch(body, /UPDATE project_ai_jobs|UPDATE project_ai_job_attempts/);
});

test('retry-cycle identity is part of fresh AI job and attempt schemas', () => {
  assert.match(source, /job_type TEXT NOT NULL DEFAULT 'analysis',[\s\S]*?retry_cycle INTEGER NOT NULL DEFAULT 1 CHECK \(retry_cycle >= 1\)/);
  assert.match(source, /attempt_no INTEGER NOT NULL,[\s\S]*?retry_cycle INTEGER NOT NULL DEFAULT 1 CHECK \(retry_cycle >= 1\)/);
  assert.match(source, /retry_cycle = project_ai_jobs\.retry_cycle \+ 1/);
  assert.match(source, /Number\(job\.retry_cycle \|\| 1\)/);
});

test('retry-cycle migration safely handles databases before or after runtime project bootstrap', () => {
  assert.match(migration, /to_regclass\('public\.project_ai_jobs'\) IS NOT NULL/);
  assert.match(migration, /to_regclass\('public\.project_ai_job_attempts'\) IS NOT NULL/);
  assert.match(migration, /project_ai_jobs_retry_cycle_positive/);
  assert.match(migration, /project_ai_job_attempts_retry_cycle_positive/);
  assert.match(runner, /'20261124_project_ai_job_retry_cycles\.sql': '7217da8c067b44c8cc5aa0c85d8fa2a347918738fbc2775c45da32a671a228bc'/);
});

test('Telegram ANALYST and DESIGNER handlers enqueue work for the fenced durable worker', () => {
  const aiStart = master.indexOf('bot.callbackQuery(/^project:ai:');
  const designStart = master.indexOf('bot.callbackQuery(/^project:design:');
  const approveStart = master.indexOf('bot.callbackQuery(/^project:approve:', designStart);
  const aiHandler = master.slice(aiStart, designStart);
  const designHandler = master.slice(designStart, approveStart);
  const worker = fs.readFileSync(path.join(__dirname, '..', 'project-ai-worker.js'), 'utf8');

  assert.match(aiHandler, /createProjectAiJob/);
  assert.match(aiHandler, /طابور التنفيذ الخلفي/);
  assert.doesNotMatch(aiHandler, /startProjectAiJobAttempt|analyzeProject\s*\(/);
  assert.match(designHandler, /analysisJob\.analysis\.readiness !== 'ready_for_design'/);
  assert.match(designHandler, /createProjectAiJob/);
  assert.doesNotMatch(designHandler, /startProjectAiJobAttempt|designProject\s*\(/);
  assert.match(worker, /String\(latest\.id\) !== String\(job\.attempt_id\)/);
  assert.match(worker, /Number\(latest\.retry_cycle\) !== Number\(job\.retry_cycle\)/);
});


test('AI job persistence redacts results and replaces raw failure text at the storage boundary', () => {
  const completionStart = source.indexOf('async function completeProjectAiJobAttempt');
  const failureStart = source.indexOf('async function failProjectAiJobAttempt', completionStart);
  const completionBody = source.slice(completionStart, failureStart);
  const failureEnd = source.indexOf('/* الوظائف القديمة', failureStart);
  const failureBody = source.slice(failureStart, failureEnd);
  assert.match(completionBody, /redactSensitiveData\(result\)\.value/);
  assert.match(completionBody, /JSON\.stringify\(safeResult\)/);
  assert.match(failureBody, /safeErrorSummary\(error, 'Project AI job failed'\)/);
  assert.doesNotMatch(failureBody, /String\(error\)|error\)\.slice/);
});

test('legacy AI job persistence helpers apply the same redaction boundary', () => {
  const start = source.indexOf('async function completeProjectAiJob(');
  const end = source.indexOf('// Deprecated compatibility hook', start);
  const body = source.slice(start, end);
  assert.match(body, /redactSensitiveData\(analysis\)\.value/);
  assert.match(body, /safeErrorSummary\(error, 'Project AI job failed'\)/);
  assert.doesNotMatch(body, /String\(error\)\.slice/);
});



const Module = require('node:module');

function loadProjectAiJobsWithPool(pool) {
  const target = require.resolve('../project-ai-jobs');
  delete require.cache[target];
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (parent && parent.filename === target && request === './db') return { pool };
    if (parent && parent.filename === target && request === './project-authorization') {
      return { assertAuthorizedManager() {} };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require(target);
  } finally {
    Module._load = originalLoad;
    delete require.cache[target];
  }
}

function createPersistenceBoundaryPool() {
  const writes = [];
  const client = {
    async query(sql, params = []) {
      const query = sql.trim();
      if (query === 'BEGIN' || query === 'COMMIT' || query === 'ROLLBACK') {
        writes.push({ query, params });
        return { rowCount: 0, rows: [] };
      }
      if (query.startsWith('SELECT id') && query.includes('FROM project_ai_jobs')) {
        return { rowCount: 1, rows: [{ id: 7 }] };
      }
      if (query.startsWith('SELECT id, status') && query.includes('FROM project_ai_job_attempts')) {
        return { rowCount: 1, rows: [{ id: 11, status: 'running' }] };
      }
      if (query.startsWith('UPDATE project_ai_job_attempts')) {
        writes.push({ query, params });
        return { rowCount: 1, rows: [{ id: 11 }] };
      }
      if (query.startsWith('UPDATE project_ai_jobs')) {
        writes.push({ query, params });
        return { rowCount: 1, rows: [{ id: 7 }] };
      }
      throw new Error('Unexpected persistence-boundary SQL: ' + query);
    },
    release() {}
  };
  return { writes, pool: { async connect() { return client; } } };
}

test('completeProjectAiJobAttempt redacts credential fields in values sent to both database writes', async () => {
  const { pool, writes } = createPersistenceBoundaryPool();
  const jobs = loadProjectAiJobsWithPool(pool);
  const secret = 'sk_test_12345678901234567890';

  await jobs.completeProjectAiJobAttempt(11, 7, {
    summary: 'completed',
    apiKey: secret
  });

  const attemptWrite = writes.find(write => write.query.startsWith('UPDATE project_ai_job_attempts'));
  const jobWrite = writes.find(write => write.query.startsWith('UPDATE project_ai_jobs'));
  assert.ok(attemptWrite, 'attempt result must be persisted');
  assert.ok(jobWrite, 'job analysis must be persisted');
  assert.equal(JSON.parse(attemptWrite.params[1]).apiKey, '[REDACTED]');
  assert.equal(JSON.parse(jobWrite.params[1]).apiKey, '[REDACTED]');
  assert.doesNotMatch(JSON.stringify(writes), /sk_test_12345678901234567890/);
});

test('failProjectAiJobAttempt persists only the fixed safe summary, never provider error text', async () => {
  const { pool, writes } = createPersistenceBoundaryPool();
  const jobs = loadProjectAiJobsWithPool(pool);
  const secret = 'PROVIDER_SECRET_VALUE_987654321';
  const failure = new Error('provider authorization token ' + secret);

  await jobs.failProjectAiJobAttempt(11, 7, failure);

  const attemptWrite = writes.find(write => write.query.startsWith('UPDATE project_ai_job_attempts'));
  const jobWrite = writes.find(write => write.query.startsWith('UPDATE project_ai_jobs'));
  assert.ok(attemptWrite, 'attempt failure must be persisted');
  assert.ok(jobWrite, 'job failure must be persisted');
  assert.equal(attemptWrite.params[1], 'Project AI job failed');
  assert.equal(jobWrite.params[1], 'Project AI job failed');
  assert.doesNotMatch(JSON.stringify(writes), /PROVIDER_SECRET_VALUE_987654321/);
});
