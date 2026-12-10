'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

function loadEstimateStore({ clientRows = [], queryRows = [] } = {}) {
  const calls = [];
  let clientQueryIndex = 0;
  let poolQueryIndex = 0;
  const client = {
    async query(sql, params) {
      calls.push({ scope: 'client', sql, params });
      if (/^SELECT e\./.test(sql.trim())) {
        return { rows: [clientRows[clientQueryIndex++] || {}], rowCount: 1 };
      }
      if (/^SELECT p\.id/.test(sql.trim())) return { rows: [{ id: 7 }], rowCount: 1 };
      if (/SELECT COALESCE\(MAX\(estimate_version\)/.test(sql)) return { rows: [{ next_version: 1 }], rowCount: 1 };
      if (/INSERT INTO project_customer_estimates/.test(sql)) {
        return { rows: [{ id: 71, project_id: 7, spec_version: 3, estimate_version: 1, status: 'pending_customer' }], rowCount: 1 };
      }
      if (/UPDATE project_customer_estimates/.test(sql)) {
        return { rows: [{ id: 71, project_id: 7, status: 'approved', execution_authorized_at: new Date() }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push({ scope: 'release' }); }
  };
  const pool = {
    async connect() { return client; },
    async query(sql, params) {
      calls.push({ scope: 'pool', sql, params });
      return { rows: queryRows[poolQueryIndex++] || [], rowCount: (queryRows[poolQueryIndex - 1] || []).length };
    }
  };
  const target = path.resolve(__dirname, '../project-customer-estimates.js');
  const previous = require.cache[target];
  delete require.cache[target];
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === './db') return { pool };
    if (request === './project-authorization') return { assertAuthorizedManager: () => true };
    return originalLoad.call(this, request, parent, isMain);
  };
  let store;
  try {
    store = require(target);
  } finally {
    Module._load = originalLoad;
    delete require.cache[target];
    if (previous) require.cache[target] = previous;
  }
  return { ...store, calls };
}

const readyEstimate = {
  schemaVersion: 1,
  status: 'ready_for_customer_review',
  customerApprovalAllowed: true,
  costs: { totalUsd: 110 }
};

test('estimate persistence accepts only a complete customer-review estimate and stores a versioned fingerprint', async () => {
  const store = loadEstimateStore();
  const saved = await store.saveProjectCustomerEstimate({
    projectId: 7, specVersion: 3, estimate: readyEstimate, adminTelegramId: '123'
  });
  assert.equal(saved.id, 71);
  assert.ok(store.calls.some(call => /INSERT INTO project_customer_estimates/.test(call.sql || '')));
  assert.ok(store.calls.some(call => call.sql === 'COMMIT'));
  assert.equal(store.calls.some(call => /UPDATE project_customer_estimates/.test(call.sql || '')), false);
});

test('estimate persistence rejects an incomplete or unpriced estimate before opening a database transaction', async () => {
  const store = loadEstimateStore();
  await assert.rejects(
    store.saveProjectCustomerEstimate({
      projectId: 7, specVersion: 3,
      estimate: { ...readyEstimate, status: 'needs_inputs', customerApprovalAllowed: false },
      adminTelegramId: '123'
    }),
    /بيانات تقدير المشروع غير صالحة/
  );
  assert.equal(store.calls.length, 0);
});

test('customer decision rejects an estimate from an older approved specification', async () => {
  const store = loadEstimateStore({
    clientRows: [{ id: 71, project_id: 7, spec_version: 2, current_spec_version: 3, status: 'pending_customer' }]
  });
  await assert.rejects(
    store.decideProjectCustomerEstimate({ estimateId: 71, telegramUserId: '555', decision: 'approved' }),
    /تقدير قديم/
  );
  assert.ok(store.calls.some(call => call.sql === 'ROLLBACK'));
});

test('execution authorization is unavailable until the customer has approved the latest estimate', async () => {
  const store = loadEstimateStore({
    clientRows: [{ id: 71, project_id: 7, spec_version: 3, current_spec_version: 3, status: 'pending_customer' }]
  });
  await assert.rejects(
    store.authorizeProjectExecution({ estimateId: 71, telegramUserId: '555' }),
    /لا يمكن تفويض التنفيذ/
  );
  assert.ok(store.calls.some(call => call.sql === 'ROLLBACK'));
});

test('manager authorization lookup considers only the latest estimate for the current specification', async () => {
  const store = loadEstimateStore({
    queryRows: [[{ id: 71, estimate_version: 2, status: 'approved', execution_authorized_at: new Date() }]]
  });
  const authorization = await store.getProjectCustomerExecutionAuthorization({
    projectId: 7, specVersion: 3, adminTelegramId: '123'
  });
  assert.equal(authorization.id, 71);
  const query = store.calls.find(call => call.scope === 'pool').sql;
  assert.match(query, /ORDER BY estimate_version DESC/);
  assert.match(query, /LIMIT 1/);
});


test('manager can retrieve only the latest pending estimate for the current approved specification to retry delivery', async () => {
  const row = {
    id: 71, project_id: 7, spec_version: 3, estimate_version: 2,
    status: 'pending_customer', estimate: readyEstimate,
    estimate_sha256: 'a'.repeat(64), customer_telegram_id: '555'
  };
  const store = loadEstimateStore({ queryRows: [[row]] });
  const saved = await store.getProjectCustomerEstimateForResend({
    estimateId: 71, adminTelegramId: '123'
  });
  assert.equal(saved.id, 71);
  assert.equal(saved.customer_telegram_id, '555');
  assert.equal(saved.estimate_sha256, 'a'.repeat(64));
  assert.equal(saved.estimate, readyEstimate);
  const query = store.calls.find(call => call.scope === 'pool').sql;
  assert.match(query, /e.status = 'pending_customer'/);
  assert.match(query, /e.spec_version = current_spec.version/);
  assert.match(query, /MAX\(latest.estimate_version\)/);
});

test('resend lookup fails closed when the estimate is no longer current or pending', async () => {
  const store = loadEstimateStore({ queryRows: [[]] });
  await assert.rejects(
    store.getProjectCustomerEstimateForResend({ estimateId: 71, adminTelegramId: '123' }),
    /لم يعد صالحاً لإعادة الإرسال/
  );
});

test('resend lookup rejects invalid estimate IDs before querying storage', async () => {
  const store = loadEstimateStore();
  await assert.rejects(
    store.getProjectCustomerEstimateForResend({ estimateId: '71x', adminTelegramId: '123' }),
    /رقم التقدير غير صالح/
  );
  assert.equal(store.calls.length, 0);
});
