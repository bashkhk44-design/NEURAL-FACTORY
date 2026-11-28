'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createProductEngineCustomApprovalTelegram } = require('../product-engine-custom-approval-telegram');
const { createProductEngineManualOperationsTelegram } = require('../product-engine-manual-operations-telegram');

test('custom approval handlers redact provider-controlled database and dispatch errors', async () => {
  const logs = [];
  const replies = [];
  const api = createProductEngineCustomApprovalTelegram({
    pool: { async query() { throw new Error('database token SECRET_VALUE'); } },
    dispatcher: { async dispatch() { throw new Error('provider token SECRET_VALUE'); } },
    isAdmin: async () => true,
    logger: { error(...args) { logs.push(args); } }
  });
  const ctx = {
    chat: { type: 'private', id: 77 },
    from: { id: 77 },
    async reply(message) { replies.push(message); return message; }
  };
  await api.showPending(ctx);
  await api.approve(ctx, '42', '81');
  assert.doesNotMatch(JSON.stringify(logs), /SECRET_VALUE/);
  assert.match(JSON.stringify(logs), /Custom approval queue failed/);
  assert.match(JSON.stringify(logs), /Custom specification approval failed/);
});

test('manual operation handlers redact database and operation errors', async () => {
  const logs = [];
  const replies = [];
  let failQuery = true;
  const pool = {
    async query() {
      if (failQuery) throw new Error('database token SECRET_VALUE');
      return { rowCount: 1, rows: [{ project_id: '42', client_id: '9', telegram_user_id: '7001' }] };
    }
  };
  const api = createProductEngineManualOperationsTelegram({
    pool,
    service: {
      topupsCatalog: {
        async transitionTopupWorkItem() { throw new Error('provider token SECRET_VALUE'); }
      },
      manualPaymentCatalog: {}
    },
    isAdmin: async () => true,
    logger: { error(...args) { logs.push(args); } }
  });
  const bot = { command(name, handler) { this[name] = handler; return this; } };
  api.register(bot);
  const ctx = {
    from: { id: 7001 },
    match: '42 81 receipt-ref',
    async reply(message) { replies.push(message); return message; }
  };
  await api.showPending(ctx);
  failQuery = false;
  await bot['topup-complete'](ctx);
  assert.doesNotMatch(JSON.stringify(logs), /SECRET_VALUE/);
  assert.match(JSON.stringify(logs), /Manual operations list failed/);
  assert.match(JSON.stringify(logs), /Manual operation transition failed/);
});


test('master and intake Telegram handlers do not log, persist, or reply with raw error messages', () => {
  for (const filename of ['telegram-master.js', 'intake-bot.js', 'project-pipeline.js', 'ai-designer.js', 'db.js', 'ai-builder.js', 'ai-deployer.js', 'ai-tester.js', 'offline-dependency-unpack.js', 'runtime-dependency-tree.js']) {
    const source = fs.readFileSync(path.join(__dirname, '..', filename), 'utf8');
    assert.doesNotMatch(
      source,
      /\b(?:error|err|runtimeError|notifyError|deliveryError|fatalError|recoveryError|databaseError|lockError|startupError)\.message\b/,
      filename + ' must not access raw error.message'
    );
    assert.doesNotMatch(
      source,
      /reason\s*:\s*(?:error|err)\.message/,
      filename + ' must not persist raw error messages'
    );
    assert.doesNotMatch(
      source,
      /console\.error\(\s*(?:error|err)\s*\)/,
      filename + ' must not log raw error objects'
    );
  }
});
