'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { saveProjectClarification } = require('../project-spec-clarifications');

function makePool({ currentVersion = 3, spec = { description: 'متجر' } } = {}) {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      calls.push({ sql: normalized, params });
      if (normalized === 'BEGIN' || normalized === 'COMMIT' || normalized === 'ROLLBACK') {
        return { rowCount: 0, rows: [] };
      }
      if (normalized.includes('FROM client_projects')) {
        return { rowCount: 1, rows: [{ id: 12 }] };
      }
      if (normalized.includes('FROM project_specs') && normalized.includes('ORDER BY version DESC')) {
        return { rowCount: 1, rows: [{ id: 9, version: currentVersion, spec }] };
      }
      if (normalized.includes('COALESCE(MAX(version)')) {
        return { rowCount: 1, rows: [{ next_version: currentVersion + 1 }] };
      }
      if (normalized.startsWith('INSERT INTO project_specs')) {
        return { rowCount: 1, rows: [{ id: 10, project_id: 12, version: currentVersion + 1, status: 'approved' }] };
      }
      return { rowCount: 1, rows: [] };
    },
    release() { calls.push({ release: true }); }
  };
  return { calls, pool: { async connect() { return client; } } };
}

const input = {
  projectId: 12,
  expectedSpecVersion: 3,
  questionIndex: 0,
  question: 'هل يحتاج المتجر إلى توصيل؟',
  answer: 'نعم، داخل المدينة.',
  adminTelegramId: '777'
};

test('saves a clarification as a new approved spec version and preserves original fields', async () => {
  const { pool, calls } = makePool();
  const result = await saveProjectClarification({ pool, ...input });
  assert.equal(result.version, 4);
  assert.equal(result.previousVersion, 3);
  assert.equal(result.spec.description, 'متجر');
  assert.equal(result.spec.clarifications[0].answer, input.answer);
  assert.ok(calls.some(call => call.sql === 'COMMIT'));
  assert.ok(calls.some(call => call.sql.includes("INSERT INTO project_events")));
  assert.ok(calls.some(call => call.sql.includes("INSERT INTO client_conversations")));
});

test('rejects a stale source spec version and rolls back without inserting a new version', async () => {
  const { pool, calls } = makePool({ currentVersion: 4 });
  await assert.rejects(
    () => saveProjectClarification({ pool, ...input }),
    /تغير إصدار المواصفات/
  );
  assert.ok(calls.some(call => call.sql === 'ROLLBACK'));
  assert.equal(calls.some(call => call.sql?.startsWith('INSERT INTO project_specs')), false);
});

test('rejects empty answers before opening a transaction', async () => {
  let connected = false;
  const pool = { async connect() { connected = true; throw new Error('unexpected'); } };
  await assert.rejects(
    () => saveProjectClarification({ pool, ...input, answer: '   ' }),
    /الإجابة مطلوبة/
  );
  assert.equal(connected, false);
});

test('rejects invalid question indexes and oversized answers', async () => {
  const { pool } = makePool();
  await assert.rejects(
    () => saveProjectClarification({ pool, ...input, questionIndex: -1 }),
    /رقم السؤال غير صالح/
  );
  await assert.rejects(
    () => saveProjectClarification({ pool, ...input, answer: 'x'.repeat(4001) }),
    /4000 حرف/
  );
});
