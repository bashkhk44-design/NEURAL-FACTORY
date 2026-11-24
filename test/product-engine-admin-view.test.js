'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatProductEngineAdminStatus } = require('../product-engine-admin-view');
const { listProductEngines } = require('../product-engine-registry');

test('admin engine status lists exactly nine engines and keeps incomplete engines closed', () => {
  const engines = listProductEngines();
  const output = formatProductEngineAdminStatus(engines);
  assert.match(output, /الجاهز للتشغيل: 0\/9/);
  for (const engine of engines) {
    assert.ok(output.includes(engine.displayName));
    assert.ok(output.includes(engine.requiredIntegrations.join('، ')));
    assert.equal(engine.implementationStatus, 'contract_only');
  }
  assert.match(output, /للقراءة فقط/);
});

test('admin engine status rejects duplicate, missing, or malformed registry entries', () => {
  const engines = listProductEngines();
  assert.throws(() => formatProductEngineAdminStatus([...engines, engines[0]]), /does not match/);
  assert.throws(() => formatProductEngineAdminStatus(engines.slice(1)), /does not match/);
  assert.throws(() => formatProductEngineAdminStatus(null), /must be an array/);
});

test('admin engine status cannot report readiness from an incomplete registry contract', () => {
  const engines = listProductEngines().map(engine => ({ ...engine }));
  engines[0].implementationStatus = 'implemented';
  engines[0].acceptanceEvidence = ['test.product-engine.media.search'];
  engines[0].unresolvedIntegrations = ['adapters.media.searchCatalog'];
  engines[0].adapterReadiness = { ready: false, missing: ['adapters.media.searchCatalog'] };
  const output = formatProductEngineAdminStatus(engines);
  assert.match(output, /الجاهز للتشغيل: 0\/9/);
  assert.match(output, /مكتبة الأفلام والمسلسلات/);
  assert.match(output, /not_ready — بيانات أو تكاملات ناقصة/);
  assert.match(output, /adapters\.media\.searchCatalog/);
});
