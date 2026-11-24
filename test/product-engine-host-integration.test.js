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
  assert.match(customerBot, /filter\(isCustomerEngineReady\)/);
  assert.match(customerBot, /conversationScope\(record, ctx\)/);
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
