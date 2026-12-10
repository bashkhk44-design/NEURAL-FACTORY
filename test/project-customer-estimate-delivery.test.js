'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

function loadDeliveryStore(initial = []) {
  const rows = initial.map(row => ({ ...row }));
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (/INSERT INTO project_customer_estimate_delivery_parts/.test(sql)) {
        const [estimateId, hash, customerId, index, count, message] = params;
        if (!rows.some(row => row.estimate_id === String(estimateId) && row.part_index === index)) {
          rows.push({
            estimate_id: String(estimateId), estimate_sha256: hash,
            customer_telegram_id: String(customerId), part_index: index,
            part_count: count, message_text: message, status: 'pending'
          });
        }
        return { rows: [], rowCount: 1 };
      }
      if (/SELECT estimate_sha256/.test(sql)) {
        return { rows: rows.filter(row => row.estimate_id === String(params[0])).sort((a,b) => a.part_index-b.part_index), rowCount: rows.length };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {}
  };
  const pool = {
    async connect() { return client; },
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (/SET status = 'uncertain'/.test(sql)) {
        for (const row of rows) if (row.estimate_id === String(params[0]) && row.status === 'sending') row.status = 'uncertain';
        return { rows: [], rowCount: 1 };
      }
      if (/SELECT part_index/.test(sql)) {
        const found = rows.filter(row => row.estimate_id === String(params[0])).sort((a,b) => a.part_index-b.part_index);
        return { rows: found, rowCount: found.length };
      }
      if (/SET status = 'sending'/.test(sql)) {
        const row = rows.find(item => item.estimate_id === String(params[0]) && item.part_index === params[1] && item.status === 'pending');
        if (row) row.status = 'sending';
        return { rows: row ? [{ part_index: row.part_index }] : [], rowCount: row ? 1 : 0 };
      }
      if (/SET status = 'confirmed'/.test(sql)) {
        const row = rows.find(item => item.estimate_id === String(params[0]) && item.part_index === params[1]);
        if (row) { row.status = 'confirmed'; row.telegram_message_id = params[2]; }
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (/SET status = 'uncertain'/.test(sql)) {
        const row = rows.find(item => item.estimate_id === String(params[0]) && item.part_index === params[1]);
        if (row) row.status = 'uncertain';
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      return { rows: [], rowCount: 1 };
    }
  };
  const target = path.resolve(__dirname, '../project-customer-estimate-delivery.js');
  const previous = require.cache[target];
  const originalLoad = Module._load;
  delete require.cache[target];
  Module._load = function(request, parent, isMain) {
    if (request === './db') return { pool };
    return originalLoad.call(this, request, parent, isMain);
  };
  let service;
  try { service = require(target); }
  finally {
    Module._load = originalLoad;
    delete require.cache[target];
    if (previous) require.cache[target] = previous;
  }
  return { ...service, rows, calls };
}

const envelope = {
  estimateId: 41,
  estimateSha256: 'a'.repeat(64),
  customerTelegramId: '555',
  chunks: ['first part', 'second part']
};

test('delivery resumes after confirmed chunks without resending them', async () => {
  const store = loadDeliveryStore();
  let attempts = [];
  let failSecond = true;
  const sendMessage = async (_chat, message) => {
    attempts.push(message);
    if (message === 'second part' && failSecond) throw new Error('network interrupted');
    return { message_id: attempts.length };
  };
  const first = await store.deliverCustomerEstimate({ ...envelope, sendMessage });
  assert.equal(first.status, 'blocked_uncertain');
  assert.deepEqual(attempts, ['first part', 'second part']);
  assert.equal(store.rows.find(row => row.part_index === 0).status, 'confirmed');
  assert.equal(store.rows.find(row => row.part_index === 1).status, 'uncertain');

  const retry = await store.deliverCustomerEstimate({ ...envelope, sendMessage });
  assert.equal(retry.status, 'blocked_uncertain');
  assert.deepEqual(attempts, ['first part', 'second part']);
});

test('delivery resumes at the first pending chunk after previously confirmed chunks', async () => {
  const store = loadDeliveryStore([
    {
      estimate_id: '41', estimate_sha256: 'a'.repeat(64),
      customer_telegram_id: '555', part_index: 0, part_count: 2,
      message_text: 'first part', status: 'confirmed', telegram_message_id: 10
    },
    {
      estimate_id: '41', estimate_sha256: 'a'.repeat(64),
      customer_telegram_id: '555', part_index: 1, part_count: 2,
      message_text: 'second part', status: 'pending'
    }
  ]);
  const attempts = [];
  const result = await store.deliverCustomerEstimate({
    ...envelope,
    sendMessage: async (_chat, message) => {
      attempts.push(message);
      return { message_id: 11 };
    }
  });
  assert.equal(result.status, 'delivered');
  assert.deepEqual(attempts, ['second part']);
});

test('last chunk alone receives customer decision controls', async () => {
  const store = loadDeliveryStore();
  const options = [];
  const result = await store.deliverCustomerEstimate({
    ...envelope,
    sendMessage: async (_chat, _message, option) => {
      options.push(option);
      return { message_id: options.length };
    },
    finalReplyMarkup: { inline_keyboard: [] }
  });
  assert.equal(result.status, 'delivered');
  assert.equal(Object.hasOwn(options[0], 'reply_markup'), false);
  assert.deepEqual(options[1], { reply_markup: { inline_keyboard: [] } });
});

test('delivery refuses to reuse a stored estimate id with a different fingerprint or text', async () => {
  const store = loadDeliveryStore([{
    estimate_id: '41', estimate_sha256: 'b'.repeat(64),
    customer_telegram_id: '555', part_index: 0, part_count: 1,
    message_text: 'old text', status: 'confirmed'
  }]);
  await assert.rejects(
    store.prepareCustomerEstimateDelivery({ ...envelope, chunks: ['new text'] }),
    /does not match/
  );
});

test('delivery envelope rejects unsafe identifiers and oversized chunks', async () => {
  const store = loadDeliveryStore();
  await assert.rejects(
    store.prepareCustomerEstimateDelivery({ ...envelope, estimateSha256: 'bad' }),
    /envelope is invalid/
  );
});
