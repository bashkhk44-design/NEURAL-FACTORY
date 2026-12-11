'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function read(file) {
  return fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
}

test('customer bot receives the product engine conversation runtime and exposes only ready services', () => {
  const botRuntime = read('bot-runtime.js');
  const customerBot = read('customer-bot.js');
  assert.match(botRuntime, /productEngineTelegramRuntime = null/);
  assert.match(botRuntime, /createCustomerBot\(record, token, \{ productEngineTelegramRuntime \}\)/);
  assert.match(customerBot, /clientBot\.command\('products'/);
  assert.match(customerBot, /clientBot\.command\('engine'/);
  assert.match(customerBot, /filter\(engine => isCustomerEngineReady\(engine\) \|\|/);
  assert.match(customerBot, /isProductEngineCapabilityReady/);
  assert.match(customerBot, /conversationScope\(record, ctx\)/);
});

test('customer intake categories match the nine active engines and exclude retired games', () => {
  const intake = read('intake-bot.js');
  for (const key of ['restaurant', 'store', 'media', 'topups', 'booking', 'services', 'support', 'payments', 'other']) {
    assert.match(intake, new RegExp("\\['" + key + "'"));
  }
  assert.doesNotMatch(intake, /\['games'/);
});

test('customer bot worker supervises conversation dispatch and result notification outboxes', () => {
  const worker = read('customer-bot-worker.js');
  assert.match(worker, /createProductEngineTelegramRuntime/);
  assert.match(worker, /createConversationOutboxWorker/);
  assert.match(worker, /createResultNotificationWorker/);
  assert.match(worker, /conversationOutboxWorker\.processBatch\(\)/);
  assert.match(worker, /resultNotificationWorker\.processBatch\(\)/);
  assert.match(worker, /productEngineTelegramRuntime,/);
});


test('health server process error handler uses a fixed safe summary', () => {
  const host = read('host.js');
  assert.match(host, /safeErrorSummary\(err, 'Health server failed'\)/);
  assert.doesNotMatch(host, /HEALTH SERVER ERROR:[^\\n]*err\.message/);
});
