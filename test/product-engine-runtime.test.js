'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createProductEngineRuntime,
  stableJson,
  sha256
} = require('../product-engine-runtime');

function makeFixture(overrides = {}, engineOverrides = {}) {
  const snapshot = overrides.snapshot || {
    schemaVersion: 1, projectId: '41', specVersion: 2, profileVersion: 1,
    product: { key: 'store', version: 1 },
    capabilities: [{ key: 'browse_products', version: 1, configuration: {} }]
  };
  const row = {
    project_id: '41',
    client_id: '9',
    telegram_user_id: '7001',
    spec_version: 2,
    capability_profile_id: '12',
    profile_version: 1,
    product_key: 'store',
    product_version: 1,
    snapshot,
    snapshot_sha256: overrides.snapshot_sha256 || sha256(stableJson(snapshot)),
    ...overrides
  };
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: overrides.noOwnership ? [] : [row], rowCount: overrides.noOwnership ? 0 : 1 };
    }
  };
  const engine = {
    productKey: 'store',
    displayName: 'Store',
    implementationStatus: 'implemented',
    acceptanceEvidence: ['test.product-engine.store.acceptance'],
    unresolvedIntegrations: [],
    customerFlows: ['browse_products', 'checkout'],
    customerActions: ['browse_products', 'request_checkout_quote'],
    requiredIntegrations: ['postgres_inventory'],
    adapterReadiness: { ready: true, missing: [] },
    ...engineOverrides
  };
  const handled = [];
  const runtime = createProductEngineRuntime({
    pool,
    engines: [engine],
    handlers: {
      store: async input => {
        handled.push(input);
        return { accepted: true, action: input.action };
      }
    }
  });
  return { runtime, calls, handled };
}

const base = {
  clientTelegramUserId: '7001',
  projectId: '41',
  productKey: 'store',
  action: 'browse_products',
  payload: { query: 'tea' }
};

test('runtime rejects malformed or duplicate injected engine registries', () => {
  const pool = { query: async () => { throw new Error('database must not be queried'); } };
  assert.throws(() => createProductEngineRuntime({ pool, engines: null }), /registry must be an array/);
  assert.throws(() => createProductEngineRuntime({
    pool,
    engines: [{ productKey: '' }]
  }), /non-empty product key/);
  assert.throws(() => createProductEngineRuntime({
    pool,
    engines: [
      { productKey: 'store' },
      { productKey: 'store' }
    ]
  }), /Duplicate product engine key/);
});

test('dispatch checks tenant/project ownership and approved profile before invoking handler', async () => {
  const fixture = makeFixture();
  const result = await fixture.runtime.dispatch(base);
  assert.deepEqual(result, { accepted: true, action: 'browse_products' });
  assert.equal(fixture.handled.length, 1);
  assert.match(fixture.calls[0].sql, /c\.telegram_user_id = \$2/);
  assert.match(fixture.calls[0].sql, /cp\.status = 'approved'/);
  assert.match(fixture.calls[0].sql, /catalog\.status = 'active'/);
  assert.match(fixture.calls[0].sql, /jsonb_array_elements\(cp\.snapshot->'capabilities'\)/);
  assert.match(fixture.calls[0].sql, /cd\.status IS DISTINCT FROM 'active'/);
  assert.match(fixture.calls[0].sql, /pc\.capability_key IS NULL/);
  assert.match(fixture.calls[0].sql, /required_pc\.required = TRUE/);
  assert.match(fixture.calls[0].sql, /selected_cap\.value->>'key'/);
  assert.match(fixture.calls[0].sql, /cp\.profile_version/);
  assert.match(fixture.calls[0].sql, /b\.project_id = p\.id/);
  assert.match(fixture.calls[0].sql, /requested_cap\.value->>'key' = \$5/);
  assert.deepEqual(fixture.calls[0].params, ['41', '7001', 'store', null, 'browse_products']);
});

test('dispatch carries a validated correlation id into the domain handler context', async () => {
  const fixture = makeFixture();
  await fixture.runtime.dispatch({ ...base, correlationId: 'tg:3:77' });
  assert.equal(fixture.handled[0].context.correlationId, 'tg:3:77');
  await assert.rejects(
    fixture.runtime.dispatch({ ...base, correlationId: 'bad id' }),
    /valid correlationId/
  );
});

test('dispatch rejects a project not owned by the requesting Telegram user', async () => {
  const fixture = makeFixture({ noOwnership: true });
  await assert.rejects(fixture.runtime.dispatch(base), /ownership.*could not be verified/i);
  assert.equal(fixture.handled.length, 0);
});

test('dispatch rejects a modified approved capability snapshot', async () => {
  const fixture = makeFixture({ snapshot_sha256: '0'.repeat(64) });
  await assert.rejects(fixture.runtime.dispatch(base), /integrity or binding verification/i);
  assert.equal(fixture.handled.length, 0);
});

test('dispatch rejects a snapshot bound to another project or product even with a matching hash', async () => {
  const snapshot = {
    schemaVersion: 1, projectId: '999', specVersion: 2, profileVersion: 1,
    product: { key: 'payments', version: 1 }, capabilities: []
  };
  const fixture = makeFixture({ snapshot, snapshot_sha256: sha256(stableJson(snapshot)) });
  await assert.rejects(fixture.runtime.dispatch(base), /integrity or binding verification/i);
  assert.equal(fixture.handled.length, 0);
});

test('dispatch rejects unknown engines and undeclared actions', async () => {
  const fixture = makeFixture();
  await assert.rejects(fixture.runtime.dispatch({ ...base, productKey: 'payments' }), /Unknown product engine/);
  await assert.rejects(fixture.runtime.dispatch({ ...base, action: 'delete_everything' }), /not declared/);
  await assert.rejects(fixture.runtime.dispatch({ ...base, action: 'approve_specification' }), /Customer action is not declared/);
  assert.equal(fixture.calls.length, 0);
});

test('dispatch fails closed when concrete adapter readiness is missing', async () => {
  const fixture = makeFixture({}, {
    adapterReadiness: { ready: false, missing: ['adapters.store.quoteCart'] }
  });
  await assert.rejects(fixture.runtime.dispatch(base), /not enabled for runtime execution/);
  assert.equal(fixture.calls.length, 0);
  assert.equal(fixture.handled.length, 0);
});

test('a ready customer capability can dispatch while sibling engine actions remain blocked', async () => {
  const fixture = makeFixture({}, {
    implementationStatus: 'contract_only',
    adapterReadiness: { ready: false, missing: ['adapters.store.quoteCart'] },
    capabilityReadiness: {
      browse_products: {
        ready: true,
        missing: [],
        acceptanceEvidence: ['test.store.telegram-postgres-acceptance']
      }
    }
  });
  const result = await fixture.runtime.dispatch(base);
  assert.deepEqual(result, { accepted: true, action: 'browse_products' });
  assert.equal(fixture.handled.length, 1);
  await assert.rejects(
    fixture.runtime.dispatch({ ...base, action: 'request_checkout_quote' }),
    /not enabled for runtime execution/
  );
  assert.equal(fixture.handled.length, 1);
  assert.equal(fixture.calls.length, 1);
});

test('capability readiness alone never authorizes runtime dispatch', async () => {
  const fixture = makeFixture({}, {
    implementationStatus: 'contract_only',
    adapterReadiness: { ready: false, missing: ['adapters.store.quoteCart'] },
    capabilityReadiness: {
      browse_products: {
        ready: true,
        missing: [],
        acceptanceEvidence: ['test.store.telegram-postgres-acceptance']
      }
    }
  });
  await assert.rejects(fixture.runtime.dispatch({ ...base, action: 'request_checkout_quote' }), /not enabled for runtime execution/);
  assert.equal(fixture.calls.length, 0);
  assert.equal(fixture.handled.length, 0);
});

test('approved capability profile must explicitly include the requested action', async () => {
  const snapshot = {
    schemaVersion: 1, projectId: '41', specVersion: 2, profileVersion: 1,
    product: { key: 'store', version: 1 }, capabilities: []
  };
  const fixture = makeFixture({ snapshot });
  await assert.rejects(
    fixture.runtime.dispatch(base),
    /not included in the approved capability profile/
  );
  assert.equal(fixture.handled.length, 0);
});

test('dispatch fails closed while an engine is contract-only', async () => {
  const fixture = makeFixture();
  const runtime = createProductEngineRuntime({
    pool: { query: async () => { throw new Error('database must not be queried'); } },
    engines: [{ productKey: 'store', implementationStatus: 'contract_only', customerFlows: ['browse_products'], customerActions: ['browse_products'] }],
    handlers: { store: async () => true }
  });
  await assert.rejects(runtime.dispatch(base), /not enabled for runtime execution/);
});

test('dispatch fails closed when an implemented engine still has unresolved integrations', async () => {
  const fixture = makeFixture({}, { requiredIntegrations: ['postgres_inventory'], unresolvedIntegrations: ['adapters.store.quoteCart'] });
  await assert.rejects(fixture.runtime.dispatch(base), /not enabled for runtime execution/);
  assert.equal(fixture.calls.length, 0);
  assert.equal(fixture.handled.length, 0);
});

test('dispatch fails closed when required integration metadata is missing', async () => {
  const runtime = createProductEngineRuntime({
    pool: { query: async () => { throw new Error('database must not be queried'); } },
    engines: [{
      productKey: 'store',
      implementationStatus: 'implemented',
      acceptanceEvidence: ['test.product-engine.store.acceptance'],
      unresolvedIntegrations: [],
      customerFlows: ['browse_products'],
      customerActions: ['browse_products']
    }],
    handlers: { store: async () => true }
  });
  await assert.rejects(runtime.dispatch(base), /not enabled for runtime execution/);
});

test('dispatch rejects non-plain, non-JSON and oversized payloads before querying', async () => {
  const fixture = makeFixture();
  await assert.rejects(fixture.runtime.dispatch({ ...base, payload: ['not', 'an', 'object'] }), /plain JSON object/);
  await assert.rejects(fixture.runtime.dispatch({ ...base, payload: new Date() }), /plain JSON object/);
  await assert.rejects(fixture.runtime.dispatch({ ...base, payload: { circular: (() => { const x = {}; x.self = x; return x; })() } }), /JSON serializable/);
  await assert.rejects(fixture.runtime.dispatch({ ...base, payload: { value: 'x'.repeat(33 * 1024) } }), /32 KiB/);
  assert.equal(fixture.calls.length, 0);
});

test('dispatch treats actor identity as optional audit metadata, separate from tenant ownership', async () => {
  const fixture = makeFixture();
  await fixture.runtime.dispatch({ ...base, actorTelegramUserId: '8888' });
  assert.equal(fixture.handled[0].context.tenant.telegramUserId, '7001');
  assert.equal(fixture.handled[0].context.actor.telegramUserId, '8888');
  await assert.rejects(fixture.runtime.dispatch({ ...base, actorTelegramUserId: 'not-a-telegram-id' }), /actor Telegram ID/);
});

test('handler receives an immutable approved capability snapshot', async () => {
  const fixture = makeFixture();
  await fixture.runtime.dispatch(base);
  const received = fixture.handled[0].context.profile.snapshot;
  assert.equal(Object.isFrozen(received), true);
  assert.equal(Object.isFrozen(received.product), true);
  assert.throws(() => { received.product.key = 'payments'; }, TypeError);
});


test('internal dispatch invokes only explicitly declared internal actions without customer tenant input', async () => {
  const snapshot = {
    schemaVersion: 1, projectId: '41', specVersion: 2, profileVersion: 1,
    product: { key: 'store', version: 1 }, capabilities: []
  };
  const calls = [];
  const engine = {
    productKey: 'store',
    displayName: 'Store',
    implementationStatus: 'implemented',
    customerFlows: ['browse_products'],
    customerActions: ['browse_products'],
    internalActions: ['process_verified_event'],
    acceptanceEvidence: ['test.product-engine.store.acceptance'],
    unresolvedIntegrations: [],
    requiredIntegrations: ['postgres_inventory'],
    adapterReadiness: { ready: true, missing: [] }
  };
  const runtime = createProductEngineRuntime({
    pool: { async query() { throw new Error('internal dispatch must not query tenant ownership'); } },
    engines: [engine],
    handlers: { store: async input => { calls.push(input); return { accepted: true }; } }
  });
  const result = await runtime.dispatchInternal({
    productKey: 'store',
    action: 'process_verified_event',
    payload: { eventId: 'evt_1' }
  });
  assert.deepEqual(result, { accepted: true });
  assert.deepEqual(calls, [{
    action: 'process_verified_event',
    payload: { eventId: 'evt_1' },
    context: null
  }]);
});

test('internal dispatch cannot invoke customer, privileged, or undeclared actions', async () => {
  const fixture = makeFixture();
  const runtime = createProductEngineRuntime({
    pool: { query: async () => { throw new Error('database must not be queried'); } },
    engines: [{
      productKey: 'store', implementationStatus: 'implemented',
      acceptanceEvidence: ['test.product-engine.store.acceptance'], unresolvedIntegrations: [],
      displayName: 'Store', customerFlows: ['browse'],
      customerActions: ['browse_products'], internalActions: ['process_event'],
      requiredIntegrations: ['postgres_inventory'], unresolvedIntegrations: [],
      acceptanceEvidence: ['test.product-engine.store.acceptance'], adapterReadiness: { ready: true, missing: [] }
    }],
    handlers: { store: async () => true }
  });
  await assert.rejects(runtime.dispatchInternal({
    productKey: 'store', action: 'browse_products', payload: {}
  }), /Internal action is not declared/);
  await assert.rejects(runtime.dispatchInternal({
    productKey: 'store', action: 'approve_specification', payload: {}
  }), /Internal action is not declared/);
  await assert.rejects(runtime.dispatchInternal({
    productKey: 'store', action: 'unknown', payload: {}
  }), /Internal action is not declared/);
  assert.equal(fixture.calls.length, 0);
});

test('internal dispatch remains disabled when engine readiness or payload validation fails', async () => {
  const runtime = createProductEngineRuntime({
    pool: { query: async () => { throw new Error('database must not be queried'); } },
    engines: [{
      productKey: 'store', implementationStatus: 'contract_only',
      displayName: 'Store', customerFlows: ['browse'],
      customerActions: ['browse_products'], internalActions: ['process_event'],
      requiredIntegrations: ['verified_internal_dispatch'], unresolvedIntegrations: [], adapterReadiness: { ready: true, missing: [] }
    }],
    handlers: { store: async () => true }
  });
  await assert.rejects(runtime.dispatchInternal({
    productKey: 'store', action: 'process_event', payload: {}
  }), /not enabled for internal runtime execution/);
  const readyRuntime = createProductEngineRuntime({
    pool: { query: async () => { throw new Error('database must not be queried'); } },
    engines: [{
      productKey: 'store', implementationStatus: 'implemented',
      acceptanceEvidence: ['test.product-engine.store.acceptance'], unresolvedIntegrations: [],
      displayName: 'Store', customerFlows: ['browse'],
      customerActions: ['browse_products'], internalActions: ['process_event'],
      requiredIntegrations: ['verified_internal_dispatch'], unresolvedIntegrations: [], adapterReadiness: { ready: true, missing: [] }
    }],
    handlers: { store: async () => true }
  });
  await assert.rejects(readyRuntime.dispatchInternal({
    productKey: 'store', action: 'process_event',
    payload: { oversized: 'x'.repeat(33 * 1024) }
  }), /32 KiB/);
});
