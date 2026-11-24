'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const registry = require('../capability-registry');

test('stable JSON sorts object keys recursively and hashes deterministically', () => {
  const left = { z: 1, nested: { b: true, a: 'x' } };
  const right = { nested: { a: 'x', b: true }, z: 1 };
  assert.equal(registry.stableJson(left), registry.stableJson(right));
  assert.equal(registry.sha256(registry.stableJson(left)),
    registry.sha256(registry.stableJson(right)));
});

test('configuration validator accepts a valid typed object', () => {
  const result = registry.validateCapabilityConfiguration({
    capability_key: 'catalog_search',
    config_schema: {
      type: 'object',
      required: ['mode'],
      additionalProperties: false,
      properties: {
        mode: { type: 'string', enum: ['basic', 'advanced'] },
        limit: { type: 'integer' },
        providerSecretRef: { type: 'string' }
      }
    }
  }, {
    mode: 'basic',
    limit: 10,
    providerSecretRef: 'PAYMENTS_PROVIDER_KEY'
  });
  assert.match(result.configurationSha256, /^[a-f0-9]{64}$/);
});

test('configuration validator rejects missing required fields and unknown fields', () => {
  const capability = {
    capability_key: 'catalog_search',
    config_schema: {
      type: 'object',
      required: ['mode'],
      additionalProperties: false,
      properties: { mode: { type: 'string' } }
    }
  };
  assert.throws(() => registry.validateCapabilityConfiguration(capability, {}), /Missing required/);
  assert.throws(() => registry.validateCapabilityConfiguration(capability, {
    mode: 'basic', unexpected: true
  }), /Unknown configuration field/);
});

test('configuration validator rejects secret values and secret-shaped field names', () => {
  const capability = {
    capability_key: 'payments',
    config_schema: { type: 'object', additionalProperties: true }
  };
  assert.throws(() => registry.validateCapabilityConfiguration(capability, {
    apiKey: 'sk-12345678901234567890'
  }), /Secret material/);
  assert.throws(() => registry.validateCapabilityConfiguration(capability, {
    nested: { password: 'not-allowed' }
  }), /Secret material/);
  assert.throws(() => registry.validateCapabilityConfiguration(capability, {
    endpoint: 'postgresql://boss:password@db.example.test/app'
  }), /Secret-like value/);
});

test('dependency graph validation detects cycles', () => {
  const items = [
    { capability_key: 'a', capability_version: 1 },
    { capability_key: 'b', capability_version: 1 }
  ];
  const dependencies = [
    { capability_key: 'a', capability_version: 1, depends_on_key: 'b', depends_on_version: 1 },
    { capability_key: 'b', capability_version: 1, depends_on_key: 'a', depends_on_version: 1 }
  ];
  assert.throws(() => registry.assertAcyclicDependencies(items, dependencies), /cycle/i);
});

test('dependency graph accepts an acyclic graph', () => {
  const items = [
    { capability_key: 'checkout', capability_version: 1 },
    { capability_key: 'catalog', capability_version: 2 }
  ];
  const dependencies = [
    { capability_key: 'checkout', capability_version: 1, depends_on_key: 'catalog', depends_on_version: 2 }
  ];
  assert.equal(registry.assertAcyclicDependencies(items, dependencies), true);
});
