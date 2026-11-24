'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createClientClarificationRequest,
  getPendingClientClarification,
  cancelClientClarification,
  hasProcessedClientClarificationUpdate,
  answerClientClarification
} = require('../project-spec-clarifications');

function createPool(handler) {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      calls.push({ sql: normalized, params });
      return handler(normalized, params, calls);
    },
    release() { calls.push({ sql: 'RELEASE' }); }
  };
  return { calls, pool: { async connect() { return client; }, async query(sql, params) {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    calls.push({ sql: normalized, params });
    return handler(normalized, params, calls);
  } } };
}

test('creates a durable clarification request only for the current approved spec version', async () => {
  const { pool, calls } = createPool((sql) => {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
    if (sql.startsWith('SELECT id FROM clients')) return { rowCount: 1, rows: [{ id: 9 }] };
    if (sql.startsWith('SELECT p.id AS project_id,') && sql.includes('source_spec_version')) {
      return { rowCount: 0, rows: [] };
    }
    if (sql.includes('FROM client_projects p')) return { rowCount: 1, rows: [{ id: 31, telegram_user_id: '9001', version: 5 }] };
    if (sql.includes("metadata->>'status' = 'pending'")) return { rowCount: 0, rows: [] };
    if (sql.startsWith('INSERT INTO client_conversations')) return { rowCount: 1, rows: [{ id: 81 }] };
    throw new Error('Unexpected SQL: ' + sql);
  });
  const request = await createClientClarificationRequest({
    pool, projectId: 31, expectedSpecVersion: 5, questionIndex: 0,
    question: 'هل يوجد توصيل؟', adminTelegramId: '7001'
  });
  assert.equal(request.requestId, 81);
  assert.equal(request.telegramUserId, '9001');
  assert.ok(calls.some(call => call.sql === 'COMMIT'));
});

test('does not create a second pending question for the same spec version', async () => {
  const { pool, calls } = createPool((sql) => {
    if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
    if (sql.startsWith('SELECT id FROM clients')) return { rowCount: 1, rows: [{ id: 9 }] };
    if (sql.startsWith('SELECT p.id AS project_id,') && sql.includes('source_spec_version')) {
      return { rowCount: 0, rows: [] };
    }
    if (sql.includes('FROM client_projects p')) return { rowCount: 1, rows: [{ id: 31, telegram_user_id: '9001', version: 5 }] };
    if (sql.includes("metadata->>'status' = 'pending'")) return { rowCount: 1, rows: [{
      id: 82, project_id: 31, metadata: { spec_version: 5 }
    }] };
    throw new Error('Unexpected SQL: ' + sql);
  });
  await assert.rejects(() => createClientClarificationRequest({
    pool, projectId: 31, expectedSpecVersion: 5, questionIndex: 1,
    question: 'ما أوقات العمل؟', adminTelegramId: '7001'
  }), /ينتظر إجابة العميل بالفعل/);
  assert.equal(calls.some(call => call.sql.startsWith('INSERT INTO client_conversations')), false);
});

test('allows only one pending clarification across all projects of a client', async () => {
  const { pool, calls } = createPool((sql) => {
    if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
    if (sql.startsWith('SELECT id FROM clients')) return { rowCount: 1, rows: [{ id: 9 }] };
    if (sql.startsWith('SELECT p.id AS project_id,') && sql.includes('source_spec_version')) {
      return { rowCount: 0, rows: [] };
    }
    if (sql.includes('FROM client_projects p')) return { rowCount: 1, rows: [{ id: 31, client_id: 9, telegram_user_id: '9001', version: 5 }] };
    if (sql.includes('FROM client_conversations m')) return { rowCount: 1, rows: [{
      id: 90, project_id: 44, metadata: { spec_version: 3 }
    }] };
    throw new Error('Unexpected SQL: ' + sql);
  });
  await assert.rejects(() => createClientClarificationRequest({
    pool, projectId: 31, expectedSpecVersion: 5, questionIndex: 0,
    question: 'هل يوجد توصيل؟', adminTelegramId: '7001'
  }), /مشروع مختلف/);
  assert.equal(calls.some(call => call.sql.startsWith('INSERT INTO client_conversations')), false);
});

test('refuses a stale clarification request before creating a pending message', async () => {
  const { pool, calls } = createPool((sql) => {
    if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
    if (sql.startsWith('SELECT id FROM clients')) return { rowCount: 1, rows: [{ id: 9 }] };
    if (sql.startsWith('SELECT p.id AS project_id,') && sql.includes('source_spec_version')) {
      return { rowCount: 0, rows: [] };
    }
    if (sql.includes('FROM client_projects p')) return { rowCount: 1, rows: [{ id: 31, telegram_user_id: '9001', version: 6 }] };
    throw new Error('Unexpected SQL: ' + sql);
  });
  await assert.rejects(() => createClientClarificationRequest({
    pool, projectId: 31, expectedSpecVersion: 5, questionIndex: 0,
    question: 'هل يوجد توصيل؟', adminTelegramId: '7001'
  }), /تغير إصدار المواصفات/);
  assert.equal(calls.some(call => call.sql.startsWith('INSERT INTO client_conversations')), false);
  assert.ok(calls.some(call => call.sql === 'ROLLBACK'));
});

test('returns the pending question only to the matching Telegram customer', async () => {
  const { pool } = createPool((sql) => {
    assert.ok(sql.includes("metadata->>'status' = 'pending'"));
    return { rowCount: 1, rows: [{
      project_id: 31, current_spec_version: 5, request_id: 81,
      question: 'هل يوجد توصيل؟',
      metadata: { spec_version: 5, question_index: 0 }
    }] };
  });
  const pending = await getPendingClientClarification({ pool, telegramUserId: '9001' });
  assert.equal(pending.isCurrent, true);
  assert.equal(pending.projectId, 31);
  assert.equal(pending.question, 'هل يوجد توصيل؟');
});

test('marks a pending clarification stale when its spec version has changed', async () => {
  let updates = 0;
  const pool = { async query(sql, params) {
    if (sql.includes('SELECT p.id AS project_id')) return { rowCount: 1, rows: [{
      project_id: 31, current_spec_version: 6, request_id: 81,
      question: 'هل يوجد توصيل؟',
      metadata: { spec_version: 5, question_index: 0 }
    }] };
    if (sql.includes("SET metadata = metadata || '{\"status\":\"stale\"}'::jsonb")) {
      updates += 1;
      assert.deepEqual(params, [81, 31]);
      return { rowCount: 1, rows: [] };
    }
    throw new Error('Unexpected SQL: ' + sql);
  } };
  const pending = await getPendingClientClarification({ pool, telegramUserId: '9001' });
  assert.equal(pending.isCurrent, false);
  assert.equal(updates, 1);
});

test('cancels only a pending clarification owned by the requesting Telegram client', async () => {
  const pool = { async query(sql, params) {
    assert.ok(sql.includes("c.telegram_user_id = $1"));
    assert.ok(sql.includes("m.metadata->>'status' = 'pending'"));
    assert.deepEqual(params, ['9001']);
    return { rowCount: 1, rows: [{ project_id: 31 }] };
  } };
  const result = await cancelClientClarification({ pool, telegramUserId: '9001' });
  assert.deepEqual(result, { cancelled: true, projectId: 31 });
});

test('recognizes a replayed Telegram update so it cannot start a new project', async () => {
  const { pool } = createPool((sql, params) => {
    assert.ok(sql.includes("metadata->>'telegram_update_id'"));
    assert.deepEqual(params, ['9001', '555']);
    return { rowCount: 1, rows: [{ '?column?': 1 }] };
  });
  assert.equal(await hasProcessedClientClarificationUpdate({
    pool, telegramUserId: '9001', telegramUpdateId: 555
  }), true);
});

test('stores a client answer and creates the next approved spec version atomically', async () => {
  const { pool, calls } = createPool((sql) => {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
    if (sql.startsWith('SELECT id FROM clients')) return { rowCount: 1, rows: [{ id: 9 }] };
    if (sql.startsWith('SELECT p.id AS project_id,') && sql.includes('source_spec_version')) {
      return { rowCount: 0, rows: [] };
    }
    if (sql.includes('JOIN LATERAL') && sql.includes('request_metadata')) return { rowCount: 1, rows: [{
      id: 31, version: 5, spec: { description: 'متجر' }, request_id: 81,
      request_question: 'هل يوجد توصيل؟',
      request_metadata: { spec_version: 5, question_index: 0, requested_by_admin: '7001' }
    }] };
    if (sql.startsWith('SELECT id, content, metadata')) return { rowCount: 1, rows: [{
      id: 81, content: 'هل يوجد توصيل؟',
      metadata: { spec_version: 5, question_index: 0, requested_by_admin: '7001' }
    }] };
    if (sql.includes('COALESCE(MAX(version)')) return { rowCount: 1, rows: [{ next_version: 6 }] };
    if (sql.startsWith('UPDATE client_conversations')) return { rowCount: 1, rows: [] };
    if (sql.startsWith('INSERT INTO client_conversations')) return { rowCount: 1, rows: [] };
    if (sql.startsWith('INSERT INTO project_specs')) return { rowCount: 1, rows: [] };
    if (sql.startsWith('INSERT INTO project_ai_jobs')) return { rowCount: 1, rows: [{ id: 901, status: 'queued' }] };
    if (sql.startsWith('INSERT INTO project_events')) return { rowCount: 1, rows: [] };
    if (sql.startsWith('UPDATE client_projects')) return { rowCount: 1, rows: [] };
    throw new Error('Unexpected SQL: ' + sql);
  });
  const result = await answerClientClarification({ pool, telegramUserId: '9001', answer: 'نعم داخل المدينة', telegramUpdateId: 555 });
  assert.deepEqual(result, {
    projectId: 31, previousVersion: 5, version: 6, aiJobId: 901, aiJobStatus: 'queued'
  });
  assert.ok(calls.some(call => call.sql === 'COMMIT'));
  assert.ok(calls.some(call => call.sql.startsWith('INSERT INTO project_specs')));
  const queuedJob = calls.find(call => call.sql.startsWith('INSERT INTO project_ai_jobs'));
  assert.ok(queuedJob, 'the new spec version must receive a durable analysis job');
  assert.deepEqual(queuedJob.params, [31, 6, '7001']);
  assert.ok(calls.some(call => call.sql.startsWith('INSERT INTO project_events')));
});

test('rejects an answer when its pending question belongs to an older spec version', async () => {
  const { pool, calls } = createPool((sql) => {
    if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
    if (sql.startsWith('SELECT id FROM clients')) return { rowCount: 1, rows: [{ id: 9 }] };
    if (sql.startsWith('SELECT p.id AS project_id,') && sql.includes('source_spec_version')) {
      return { rowCount: 0, rows: [] };
    }
    if (sql.includes('JOIN LATERAL') && sql.includes('request_metadata')) return { rowCount: 1, rows: [{
      id: 31, version: 6, spec: { description: 'متجر' }, request_id: 81,
      request_question: 'هل يوجد توصيل؟',
      request_metadata: { spec_version: 5, question_index: 0 }
    }] };
    if (sql.startsWith('SELECT id, content, metadata')) return { rowCount: 1, rows: [{
      id: 81, content: 'هل يوجد توصيل؟',
      metadata: { spec_version: 5, question_index: 0 }
    }] };
    throw new Error('Unexpected SQL: ' + sql);
  });
  await assert.rejects(() => answerClientClarification({
    pool, telegramUserId: '9001', answer: 'نعم', telegramUpdateId: 556
  }), /انتهت صلاحية السؤال/);
  assert.equal(calls.some(call => call.sql.startsWith('INSERT INTO project_specs')), false);
  assert.ok(calls.some(call => call.sql === 'ROLLBACK'));
});

test('rejects a missing Telegram update identity before opening a transaction', async () => {
  let connected = false;
  const pool = { async connect() { connected = true; throw new Error('unexpected'); } };
  await assert.rejects(() => answerClientClarification({
    pool, telegramUserId: '9001', answer: 'نعم', telegramUpdateId: null
  }), /معرف رسالة Telegram غير صالح/);
  assert.equal(connected, false);
});

test('rejects empty and oversized client answers', async () => {
  let connected = false;
  const pool = { async connect() { connected = true; throw new Error('unexpected'); } };
  await assert.rejects(() => answerClientClarification({ pool, telegramUserId: '9001', answer: ' ' }), /الإجابة مطلوبة/);
  await assert.rejects(() => answerClientClarification({ pool, telegramUserId: '9001', answer: 'x'.repeat(4001) }), /4000 حرف/);
  assert.equal(connected, false);
});
