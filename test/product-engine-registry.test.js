'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { listProductEngines, getProductEngine } = require('../product-engine-registry');
const EXPECTED = ['media','topups','store','restaurant','booking','services','support','payments','custom'];
test('all nine active product keys have one explicit engine contract', () => {
  const engines = listProductEngines();
  assert.deepEqual(engines.map(item => item.productKey).sort(), [...EXPECTED].sort());
  assert.equal(new Set(engines.map(item => item.productKey)).size, 9);
  for (const engine of engines) {
    assert.equal(engine.implementationStatus, 'contract_only');
    assert.deepEqual(engine.acceptanceEvidence, []);
    assert.ok(engine.customerFlows.length);
    assert.ok(engine.customerActions.length);
    assert.ok(Array.isArray(engine.privilegedActions));
    assert.ok(Array.isArray(engine.internalActions));
    assert.ok(engine.requiredIntegrations.length);
    assert.ok(engine.safetyRules.length);
    assert.ok(getProductEngine(engine.productKey));
  }
});
test('disabled games and unknown product keys fail closed', () => { assert.equal(getProductEngine('games'), null); assert.equal(getProductEngine('other'), null); assert.equal(getProductEngine('unknown'), null); });
test('payment, top-up, media and booking contracts retain mandatory safety gates', () => {
  const payments = getProductEngine('payments'); assert.ok(payments.safetyRules.some(rule => rule.includes('بيانات البطاقات'))); assert.ok(payments.requiredIntegrations.includes('signed_webhook_verification'));
  const topups = getProductEngine('topups'); assert.ok(topups.requiredIntegrations.includes('idempotency'));
  const media = getProductEngine('media'); assert.ok(media.safetyRules.some(rule => rule.includes('مخول')));
  const booking = getProductEngine('booking'); assert.ok(booking.requiredIntegrations.includes('conflict_safe_slots'));
});
