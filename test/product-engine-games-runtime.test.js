'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateGameRules, createGamesEngineHandler } = require('../product-engines/games-runtime');

const rules = {
  version: 3,
  questions: [
    { id: 'q1', prompt: '2 + 2 = ?', options: ['3', '4'], answer: '4' },
    { id: 'q2', prompt: 'Capital of France?', options: ['Paris', 'Rome'], answer: 'Paris' }
  ]
};

function makeContext() {
  return { tenant: { clientId: '12', telegramUserId: '7001' }, actor: { telegramUserId: '8888' }, project: { id: '55', specVersion: 2 } };
}

test('game rules require bounded, versioned, unique questions', () => {
  const clean = validateGameRules(rules);
  assert.equal(clean.version, 3);
  assert.equal(clean.questions.length, 2);
  assert.equal(Object.isFrozen(clean.questions), true);
  assert.throws(() => validateGameRules({ version: 0, questions: [] }), /1-50 questions/);
  assert.throws(() => validateGameRules({ version: 1, questions: [rules.questions[0], rules.questions[0]] }), /invalid or duplicated/);
  assert.throws(() => validateGameRules({ version: 1, questions: [{ ...rules.questions[0], answer: '' }] }), /invalid or duplicated/);
  assert.throws(() => validateGameRules({ version: 1, questions: Array.from({length: 51}, (_, i) => ({ ...rules.questions[0], id: 'q'+i })) }), /1-50 questions/);
});

test('game start hides correct answers and scopes published-game lookup to tenant project', async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('SELECT id, rules_version, rules')) return { rowCount: 1, rows: [{ id: '8', rules_version: 3, rules }] };
      if (sql.includes('INSERT INTO product_game_sessions')) return { rowCount: 1, rows: [{ id: '91', status: 'active', score: 0, rules_version: 3, rules_snapshot: rules }] };
      return { rowCount: 0, rows: [] };
    },
    release() {}
  };
  const pool = { connect: async () => client, query: async () => ({ rowCount: 0, rows: [] }) };
  const handler = createGamesEngineHandler({ pool });
  const result = await handler({ action: 'start_game', payload: { gameId: '8', requestId: 'request-0001' }, context: makeContext() });
  assert.equal(result.sessionId, '91');
  assert.equal(result.questions[0].prompt, '2 + 2 = ?');
  assert.equal('answer' in result.questions[0], false);
  assert.equal(result.rulesVersion, 3);
  assert.match(calls[1].sql, /project_id = \$2 AND client_id = \$3/);
  assert.deepEqual(calls[1].params, ['8', '55', '12']);
  assert.equal(calls[2].params[3], '8888');
});

test('game sessions reject missing verified player identity instead of using the tenant owner ID', async () => {
  const pool = { connect: async () => { throw new Error('database must not be opened'); }, query: async () => { throw new Error('database must not be queried'); } };
  const handler = createGamesEngineHandler({ pool });
  const context = { tenant: { clientId: '12', telegramUserId: '7001' }, project: { id: '55' } };
  await assert.rejects(handler({ action: 'start_game', payload: { gameId: '8', requestId: 'request-0001' }, context }), /verified player Telegram identity/);
  await assert.rejects(handler({ action: 'view_score', payload: { sessionId: '91' }, context }), /verified player Telegram identity/);
});

test('game start rejects missing or cross-tenant games and invalid idempotency keys', async () => {
  const client = { async query(sql) {
    if (sql.includes('SELECT id, rules_version, rules')) return { rowCount: 0, rows: [] };
    return { rowCount: 0, rows: [] };
  }, release() {} };
  const pool = { connect: async () => client, query: async () => ({ rowCount: 0, rows: [] }) };
  const handler = createGamesEngineHandler({ pool });
  await assert.rejects(handler({ action: 'start_game', payload: { gameId: '8', requestId: 'request-0001' }, context: makeContext() }), /Published game was not found/);
  await assert.rejects(handler({ action: 'start_game', payload: { gameId: '8', requestId: 'bad' }, context: makeContext() }), /idempotency/);
});

test('unsupported game actions fail closed and score reads remain player-scoped', async () => {
  const pool = {
    connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release() {} }),
    query: async (sql) => ({ rows: [], rowCount: 0 })
  };
  const handler = createGamesEngineHandler({ pool });
  await assert.rejects(handler({ action: 'erase_scores', payload: {}, context: makeContext() }), /Unsupported games engine action/);
  await assert.rejects(handler({ action: 'view_score', payload: { sessionId: '9' }, context: makeContext() }), /Game session was not found/);
});


test('game lifecycle creates and updates project-scoped drafts, then publishes and archives them', async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('INSERT INTO product_games')) return { rowCount: 1, rows: [{ id: '41', title: params[2], status: 'draft', rules_version: 1 }] };
      if (sql.includes("SET status = 'published'")) return { rowCount: 1, rows: [{ id: '41', title: 'Quiz', status: 'published', rules_version: 2 }] };
      if (sql.includes("SET status = 'archived'")) return { rowCount: 1, rows: [{ id: '41', title: 'Quiz', status: 'archived', rules_version: 2 }] };
      return { rowCount: 1, rows: [] };
    },
    async connect() {
      return {
        async query(sql, params) {
          calls.push({ sql, params });
          if (sql.includes('INSERT INTO product_games')) return { rowCount: 1, rows: [{ id: '41', title: params[2], status: 'draft', rules_version: 1 }] };
          if (sql.includes('SELECT id, rules_version')) return { rowCount: 1, rows: [{ id: '41', rules_version: 1 }] };
          if (sql.includes('UPDATE product_games')) return { rowCount: 1, rows: [{ id: '41', title: params[3], status: 'draft', rules_version: params[5] }] };
          return { rowCount: 1, rows: [] };
        },
        release() {}
      };
    }
  };
  const handler = createGamesEngineHandler({ pool });
  const questions = [{ id: 'q1', prompt: '1+1?', options: ['2','3'], answer: '2' }];
  const created = await handler({ action: 'create_game', payload: { title: 'Quiz', description: 'Math', questions }, context: makeContext() });
  assert.equal(created.status, 'draft');
  assert.ok(calls.some(call => call.sql === 'BEGIN'));
  assert.ok(calls.some(call => call.sql === 'COMMIT'));
  assert.ok(calls.findIndex(call => call.sql.includes('INSERT INTO product_games')) < calls.findIndex(call => call.sql.includes('INSERT INTO project_events')));
  const createInsert = calls.find(call => call.sql.includes('INSERT INTO product_games'));
  assert.deepEqual(createInsert.params.slice(0, 2), ['55', '12']);
  const updated = await handler({ action: 'update_game', payload: { gameId: '41', title: 'Quiz v2', description: '', questions }, context: makeContext() });
  assert.equal(updated.rules_version, 2);
  assert.equal(calls.find(call => call.sql.includes('SELECT id, rules_version')).sql.includes('project_id = $2 AND client_id = $3'), true);
  assert.equal((await handler({ action: 'publish_game', payload: { gameId: '41' }, context: makeContext() })).status, 'published');
  assert.equal((await handler({ action: 'archive_game', payload: { gameId: '41' }, context: makeContext() })).status, 'archived');
});

test('game lifecycle rejects invalid question rules and refuses cross-project publication', async () => {
  const pool = {
    query: async sql => ({ rowCount: sql.includes("SET status = 'published'") ? 0 : 1, rows: [] }),
    connect: async () => ({ query: async () => ({ rowCount: 0, rows: [] }), release() {} })
  };
  const handler = createGamesEngineHandler({ pool });
  await assert.rejects(handler({ action: 'create_game', payload: { title: 'Bad', questions: [] }, context: makeContext() }), /1-50 questions/);
  await assert.rejects(handler({ action: 'publish_game', payload: { gameId: '41' }, context: makeContext() }), /Only a draft belonging to this project/);
});
