'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createProductEngineTelegramAuthorizers
} = require('../product-engine-telegram-authorizers');
const {
  createTelegramPrivilegedProductEngineDispatcher
} = require('../product-engine-telegram-privileged');

test('configured Telegram owner authorizer is enforced by privileged dispatcher before tenant lookup', async () => {
  const auth = createProductEngineTelegramAuthorizers({ adminId: '7001' });
  let tenantLookups = 0;
  let dispatches = 0;
  const dispatcher = createTelegramPrivilegedProductEngineDispatcher({
    service: {
      async dispatchPrivileged(input) {
        dispatches++;
        assert.equal(input.context.actor.telegramUserId, '7001');
        assert.equal(input.context.tenant.telegramUserId, '9001');
        assert.equal(input.context.tenant.clientId, '7');
        assert.equal(input.context.project.id, '42');
        return { accepted: true };
      }
    },
    pool: {
      async query() {
        tenantLookups++;
        return {
          rowCount: 1,
          rows: [{ project_id: '42', client_id: '7', telegram_user_id: '9001' }]
        };
      }
    },
    authorizeActor: auth.authorizeActor
  });

  const ownerContext = {
    from: { id: 7001 },
    chat: { id: 7001, type: 'private' }
  };
  assert.deepEqual(await dispatcher.dispatch(ownerContext, {
    projectId: '42',
    productKey: 'custom',
    action: 'approve_specification',
    payload: { requestId: '12' }
  }), { accepted: true });
  assert.equal(tenantLookups, 1);
  assert.equal(dispatches, 1);

  await assert.rejects(dispatcher.dispatch({
    from: { id: 8002 },
    chat: { id: 8002, type: 'private' }
  }, {
    projectId: '42',
    productKey: 'custom',
    action: 'approve_specification',
    payload: { requestId: '12' }
  }), /authorization failed/);
  assert.equal(tenantLookups, 1);
  assert.equal(dispatches, 1);
});

test('configured owner authorizer denies staff replies until a staff registry exists', async () => {
  const auth = createProductEngineTelegramAuthorizers({ adminId: '7001' });
  let tenantLookups = 0;
  const dispatcher = createTelegramPrivilegedProductEngineDispatcher({
    service: { async dispatchPrivileged() { throw new Error('must not dispatch'); } },
    pool: {
      async query() {
        tenantLookups++;
        return { rowCount: 0, rows: [] };
      }
    },
    authorizeActor: auth.authorizeActor
  });

  await assert.rejects(dispatcher.dispatch({
    from: { id: 7001 },
    chat: { id: 7001, type: 'private' }
  }, {
    projectId: '42',
    productKey: 'support',
    action: 'staff_reply',
    payload: { ticketId: '15', message: 'reply' }
  }), /authorization failed/);
  assert.equal(tenantLookups, 0);
});


test('owner specification approval remains available as a human control-plane gate before custom product execution', async () => {
  const crypto = require('node:crypto');
  const { createProductEngineService } = require('../product-engine-service');
  const auth = createProductEngineTelegramAuthorizers({ adminId: '7001' });
  const specification = {
    schemaVersion: 1,
    projectId: '42',
    productKey: 'custom',
    version: 1,
    requirements: {
      title: 'Demo bot',
      productType: 'Telegram bot',
      audience: 'Customers',
      features: ['Browse catalog'],
      constraints: '',
      references: []
    }
  };
  const canonical = (value) => {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value && typeof value === 'object') {
      return '{' + Object.keys(value).sort().map(key =>
        JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
    }
    return JSON.stringify(value);
  };
  const specificationSha256 = crypto.createHash('sha256')
    .update(canonical(specification)).digest('hex');
  const original = {
    id: '12',
    project_id: '42',
    client_id: '7',
    product_key: 'custom',
    record_type: 'custom_project_request',
    status: 'spec_submitted',
    idempotency_key: 'custom-req-0001',
    payload: {},
    result: {
      specVersion: 1,
      specification,
      specificationSha256,
      approvalRequired: true
    },
    updated_at: '2026-11-23T01:00:00.000Z'
  };
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ kind: 'pool', sql, params });
      if (sql.includes('FROM client_projects p')) {
        return { rowCount: 1, rows: [{ project_id: '42', client_id: '7', telegram_user_id: '9001' }] };
      }
      if (/FROM product_engine_records r/.test(sql)) {
        return { rowCount: 1, rows: [structuredClone(original)] };
      }
      throw new Error('Unexpected pool query in owner approval integration test');
    },
    async connect() {
      return {
        async query(sql, params) {
          calls.push({ kind: 'client', sql, params });
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
            return { rowCount: 0, rows: [] };
          }
          if (/FROM client_projects p/.test(sql)) {
            return { rowCount: 1, rows: [{
              id: '42', client_id: '7', name: 'Demo project',
              business_type: 'other', status: 'collecting_requirements',
              telegram_user_id: '9001'
            }] };
          }
          if (/FROM product_engine_records/.test(sql) && /FOR UPDATE/.test(sql)) {
            return { rowCount: 1, rows: [structuredClone(original)] };
          }
          if (/SELECT COALESCE\(MAX\(version\), 0\) \+ 1/.test(sql)) {
            return { rowCount: 1, rows: [{ next_version: 1 }] };
          }
          if (/INSERT INTO project_specs/.test(sql)) return { rowCount: 1, rows: [] };
          if (/UPDATE client_projects/.test(sql)) return { rowCount: 1, rows: [{ id: '42' }] };
          if (/INSERT INTO project_ai_jobs/.test(sql)) {
            return { rowCount: 1, rows: [{ id: '77', status: 'queued' }] };
          }
          if (/UPDATE product_engine_records/.test(sql)) {
            return {
              rowCount: 1,
              rows: [{
                ...original,
                status: params[6],
                result: JSON.parse(params[7]),
                updated_at: '2026-11-23T01:00:01.000Z'
              }]
            };
          }
          if (/INSERT INTO project_events/.test(sql)) return { rowCount: 1, rows: [] };
          throw new Error('Unexpected transaction query in owner approval integration test: ' + sql);
        },
        release() {}
      };
    }
  };
  const service = createProductEngineService({
    pool,
    authorizeOwner: auth.authorizeOwner,
    authorizeStaff: auth.authorizeStaff
  });
  const dispatcher = createTelegramPrivilegedProductEngineDispatcher({
    service,
    pool,
    authorizeActor: auth.authorizeActor
  });

  const approved = await dispatcher.dispatch({
    from: { id: 7001 },
    chat: { id: 7001, type: 'private' }
  }, {
    projectId: '42',
    productKey: 'custom',
    action: 'approve_specification',
    payload: { requestId: '12' }
  });
  assert.equal(approved.status, 'spec_approved');
  assert.equal(approved.result.approved, true);
  assert.equal(approved.result.approvedBy, '7001');
  assert.equal(calls.filter(call => call.kind === 'pool').length, 3);
  assert.equal(approved.result.platformSpecVersion, 1);
  assert.equal(approved.result.analystJobId, '77');
  assert.equal(calls.some(call => call.kind === 'client' && /INSERT INTO project_specs/.test(call.sql)), true);
  assert.equal(calls.some(call => call.kind === 'client' && /INSERT INTO project_ai_jobs/.test(call.sql)), true);
  assert.equal(calls.some(call => call.kind === 'client' && /UPDATE product_engine_records/.test(call.sql)), true);
});
