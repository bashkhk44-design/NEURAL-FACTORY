'use strict';

const { listProductEngines } = require('./product-engine-registry');
const { isProductEngineRuntimeReady } = require('./product-engine-readiness');
const { isProductEngineCapabilityReady } = require('./product-engine-capability-readiness');
const { getConversationActionSchema } = require('./product-engine-conversation-schemas');
const { getActionOutputContract } = require('./product-engine-output-contracts');

const CONTRACT_VERSION = 1;
const ACCESS_SCOPES = Object.freeze(['customer', 'privileged', 'internal']);
const KEY = /^[a-z][a-z0-9_]{1,63}$/;

function requireEngineList(engines) {
  if (!Array.isArray(engines)) {
    throw new TypeError('Product engine definitions must be an array.');
  }
  const seen = new Set();
  for (const engine of engines) {
    if (!engine || typeof engine !== 'object' ||
        !KEY.test(String(engine.productKey || '')) || seen.has(engine.productKey)) {
      throw new TypeError('Capability adapter received an invalid or duplicate product engine.');
    }
    seen.add(engine.productKey);
  }
  return engines;
}

function collectEngineActions(engine) {
  const groups = [
    ['customer', engine.customerActions],
    ['privileged', engine.privilegedActions],
    ['internal', engine.internalActions]
  ];
  const actions = [];
  for (const [accessScope, values] of groups) {
    if (!Array.isArray(values)) {
      throw new TypeError('Product engine action groups must be arrays.');
    }
    for (const action of values) {
      if (!KEY.test(String(action || ''))) {
        throw new TypeError('Product engine contains an invalid action key.');
      }
      actions.push({ action, accessScope });
    }
  }
  return actions;
}

function createUniversalCapabilityAdapter({
  engines = listProductEngines(),
  readiness = isProductEngineRuntimeReady
} = {}) {
  requireEngineList(engines);
  if (typeof readiness !== 'function') {
    throw new TypeError('Capability readiness resolver must be a function.');
  }

  function listCapabilities() {
    const capabilities = [];
    for (const engine of engines) {
      const engineReady = engine.implementationStatus === 'implemented' &&
        readiness(engine) === true;
      for (const { action, accessScope } of collectEngineActions(engine)) {
        const conversationSchema = accessScope === 'customer'
          ? getConversationActionSchema(engine.productKey, action)
          : null;
        const inputSchema = conversationSchema || null;
        const outputContract = accessScope === 'customer'
          ? getActionOutputContract(engine.productKey, action)
          : null;
        const outputSchema = outputContract?.outputSchema || null;
        const capabilityReadiness = engine.capabilityReadiness?.[action] || null;
        const capabilityReady = accessScope === 'customer' &&
          isProductEngineCapabilityReady(engine, action);
        const actionReady = (engineReady || capabilityReady) &&
          (accessScope !== 'customer' || inputSchema !== null);
        capabilities.push(Object.freeze({
          capabilityKey: 'product.' + engine.productKey + '.' + action,
          contractVersion: CONTRACT_VERSION,
          productKey: engine.productKey,
          action,
          description: engine.actionDescriptions?.[action] || '',
          inputSchema,
          outputContract,
          outputContractStatus: !outputContract ? 'not_applicable' :
            outputContract.customerProjectionStatus === 'defined'
              ? 'customer_projection_defined' : 'observed_shape_projection_pending',
          outputSchema,
          inputSchemaStatus: inputSchema ? 'defined' : 'not_defined',
          outputSchemaStatus: outputSchema ? 'defined' : 'not_defined',
          schemaStatus: inputSchema
            ? outputSchema ? 'input_output_defined' : 'input_defined_output_pending'
            : 'not_defined',
          accessScope,
          implementationStatus: engine.implementationStatus,
          readiness: actionReady ? 'ready' : 'blocked',
          requiredIntegrations: Object.freeze([...(capabilityReady
            ? capabilityReadiness.requiredIntegrations || []
            : engine.requiredIntegrations || [])]),
          acceptanceEvidence: Object.freeze([...(capabilityReady
            ? capabilityReadiness.acceptanceEvidence
            : engine.acceptanceEvidence || [])]),
          dispatchAllowed: false
        }));
      }
    }
    return Object.freeze(capabilities);
  }

  function planSelection({ requestedCapabilityKeys = [] } = {}) {
    if (!Array.isArray(requestedCapabilityKeys) ||
        requestedCapabilityKeys.some(key => typeof key !== 'string' || !key.trim())) {
      throw new TypeError('Requested capability keys must be a string array.');
    }
    const catalog = listCapabilities();
    const byKey = new Map(catalog.map(item => [item.capabilityKey, item]));
    const requested = [...new Set(requestedCapabilityKeys.map(key => key.trim()))];
    const selected = [];
    const blocked = [];
    const unknown = [];

    for (const key of requested) {
      const capability = byKey.get(key);
      if (!capability) {
        unknown.push(key);
      } else if (capability.readiness === 'ready') {
        selected.push(capability);
      } else {
        blocked.push(capability);
      }
    }

    return Object.freeze({
      contractVersion: CONTRACT_VERSION,
      requestedCapabilityKeys: Object.freeze(requested),
      selected: Object.freeze(selected),
      blocked: Object.freeze(blocked),
      unknown: Object.freeze(unknown),
      requiresCapabilityBuild: unknown.length > 0,
      dispatchAllowed: false,
      sideEffects: Object.freeze([])
    });
  }

  return Object.freeze({ listCapabilities, planSelection });
}

module.exports = {
  CONTRACT_VERSION,
  ACCESS_SCOPES,
  createUniversalCapabilityAdapter
};
