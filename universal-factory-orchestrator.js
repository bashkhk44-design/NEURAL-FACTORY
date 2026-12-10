'use strict';

const { createUniversalCapabilityAdapter } = require('./universal-capability-adapter');

const FEATURE_FLAG = 'UNIVERSAL_FACTORY_ORCHESTRATOR_ENABLED';
const MAX_CANDIDATES = 60;
const MAX_MISSING_REQUIREMENTS = 20;

function cleanStrings(value, limit, maxLength) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(item => typeof item === 'string')
    .map(item => item.trim().slice(0, maxLength)).filter(Boolean))].slice(0, limit);
}

function createUniversalFactoryOrchestrator({
  enabled = process.env[FEATURE_FLAG] === 'true',
  capabilityAdapter = createUniversalCapabilityAdapter()
} = {}) {
  if (typeof enabled !== 'boolean' || !capabilityAdapter ||
      typeof capabilityAdapter.listCapabilities !== 'function' ||
      typeof capabilityAdapter.planSelection !== 'function') {
    throw new TypeError('Universal orchestrator configuration is invalid.');
  }

  function plan({ analysis, customerApproved = false, dryRun = true } = {}) {
    if (dryRun !== true) {
      throw new Error('Only dry-run planning is supported; execution is not implemented.');
    }
    if (!analysis || typeof analysis !== 'object' || Array.isArray(analysis)) {
      throw new TypeError('A normalized analyst result is required.');
    }

    const requested = cleanStrings(analysis.requestedCapabilityKeys, MAX_CANDIDATES, 160);
    const missingRequirements = cleanStrings(analysis.missingRequirements, MAX_MISSING_REQUIREMENTS, 240);
    const customerKeys = new Set(capabilityAdapter.listCapabilities()
      .filter(item => item && item.accessScope === 'customer')
      .map(item => item.capabilityKey));
    const customerRequests = requested.filter(key => customerKeys.has(key));
    const nonCustomerRequests = requested.filter(key => !customerKeys.has(key));
    const selection = capabilityAdapter.planSelection({
      requestedCapabilityKeys: customerRequests
    });
    const readyCapabilities = selection.selected.map(item => item.capabilityKey);
    const blockedCapabilities = selection.blocked.map(item => item.capabilityKey);
    const unknownCandidates = [...new Set([
      ...nonCustomerRequests,
      ...selection.unknown
    ])];
    const requiresCustomBuild = analysis.requiresCustomBuild === true ||
      readyCapabilities.length === 0 || blockedCapabilities.length > 0 || unknownCandidates.length > 0;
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
      requestedCapabilityKeys: Object.freeze(requested),
      missingRequirements: Object.freeze(missingRequirements),
      readyCapabilities: Object.freeze(readyCapabilities),
      blockedCapabilities: Object.freeze(blockedCapabilities),
      unknownCandidates: Object.freeze(unknownCandidates),
      requiresCapabilityBuild: unknownCandidates.length > 0,
      // Legacy approvalState is retained for compatibility; explicit scopes below
      // prevent specification approval from being mistaken for budget approval.
      approvalState,
      specificationApprovalState: customerApproved === true ? 'approved' : 'pending',
      budgetApprovalState: 'not_assessed',
      executionAuthorization: 'not_authorized',
      requiresCustomerApproval: customerApproved !== true,
      dispatchAllowed: false,
      sideEffects: Object.freeze([]),
      reason: enabled
        ? 'Planning only. Customer-scope capability selection is advisory; approval, readiness, service, and project-pipeline gates remain authoritative.'
        : 'Feature flag is off. No dispatch or side effects are possible.'
    });
  }

  return Object.freeze({ plan, enabled, featureFlag: FEATURE_FLAG });
}

module.exports = {
  FEATURE_FLAG,
  createUniversalFactoryOrchestrator
};
