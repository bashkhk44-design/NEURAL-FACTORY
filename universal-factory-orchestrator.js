'use strict';

const { listProductEngines } = require('./product-engine-registry');
const { isProductEngineRuntimeReady } = require('./product-engine-readiness');

const FEATURE_FLAG = 'UNIVERSAL_FACTORY_ORCHESTRATOR_ENABLED';
const ENGINE_KEYS = Object.freeze([
  'media', 'topups', 'store', 'restaurant', 'booking',
  'services', 'support', 'payments', 'custom'
]);
const MAX_CANDIDATES = 9;
const MAX_MISSING_REQUIREMENTS = 20;

function cleanStrings(value, limit, maxLength) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(item => typeof item === 'string')
    .map(item => item.trim().slice(0, maxLength)).filter(Boolean))].slice(0, limit);
}

function createUniversalFactoryOrchestrator({
  enabled = process.env[FEATURE_FLAG] === 'true',
  engines = listProductEngines(),
  readiness = engine => engine?.ready === true || isProductEngineRuntimeReady(engine)
} = {}) {
  if (typeof enabled !== 'boolean' || !Array.isArray(engines) || typeof readiness !== 'function') {
    throw new TypeError('Universal orchestrator configuration is invalid.');
  }
  const byKey = new Map();
  for (const engine of engines) {
    if (!engine || !ENGINE_KEYS.includes(engine.productKey) || byKey.has(engine.productKey)) {
      throw new Error('Universal orchestrator received an unknown or duplicate engine definition.');
    }
    byKey.set(engine.productKey, engine);
  }

  function plan({ analysis, customerApproved = false, dryRun = true } = {}) {
    if (dryRun !== true) {
      throw new Error('Only dry-run planning is supported; execution is not implemented.');
    }
    if (!analysis || typeof analysis !== 'object' || Array.isArray(analysis)) {
      throw new TypeError('A normalized analyst result is required.');
    }
    const requested = cleanStrings(analysis.capabilityCandidates, MAX_CANDIDATES, 64);
    const missingRequirements = cleanStrings(analysis.missingRequirements, MAX_MISSING_REQUIREMENTS, 240);
    const unknownCandidates = requested.filter(key => !ENGINE_KEYS.includes(key) || !byKey.has(key));
    const candidates = requested.filter(key => ENGINE_KEYS.includes(key) && byKey.has(key));
    const readyCapabilities = candidates.filter(key => readiness(byKey.get(key)) === true);
    const blockedCapabilities = candidates.filter(key => !readyCapabilities.includes(key));
    const requiresCustomBuild = analysis.requiresCustomBuild === true || candidates.length === 0 ||
      (candidates.length > 0 && readyCapabilities.length === 0);
    const route = missingRequirements.length > 0
      ? 'collect_requirements'
      : requiresCustomBuild ? 'existing_custom_project_pipeline' : 'ready_product_capabilities';
    const approvalState = customerApproved === true ? 'customer_approved' : 'awaiting_customer_approval';
    const featureState = enabled ? 'enabled_for_dry_run' : 'disabled';

    return Object.freeze({
      featureFlag: FEATURE_FLAG,
      featureState,
      mode: 'dry_run',
      route,
      summary: typeof analysis.summary === 'string' ? analysis.summary.trim().slice(0, 1200) : '',
      missingRequirements: Object.freeze(missingRequirements),
      readyCapabilities: Object.freeze(readyCapabilities),
      blockedCapabilities: Object.freeze(blockedCapabilities),
      unknownCandidates: Object.freeze(unknownCandidates),
      approvalState,
      requiresCustomerApproval: customerApproved !== true,
      dispatchAllowed: false,
      sideEffects: Object.freeze([]),
      reason: enabled
        ? 'Planning only. Existing approval, readiness, service, and project-pipeline gates remain authoritative.'
        : 'Feature flag is off. No dispatch or side effects are possible.'
    });
  }

  return Object.freeze({ plan, enabled, featureFlag: FEATURE_FLAG });
}

module.exports = {
  ENGINE_KEYS,
  FEATURE_FLAG,
  createUniversalFactoryOrchestrator
};
