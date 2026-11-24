'use strict';

/**
 * Shared fail-closed readiness contract for customer menus, admin reporting,
 * and runtime dispatch. Adapter readiness is computed from the canonical
 * dependency manifest by product-engine-service, never from declared labels.
 */
function isProductEngineRuntimeReady(engine) {
  return Boolean(
    engine &&
    engine.implementationStatus === 'implemented' &&
    typeof engine.displayName === 'string' &&
    engine.displayName.trim().length > 0 &&
    Array.isArray(engine.customerFlows) &&
    engine.customerFlows.length > 0 &&
    Array.isArray(engine.customerActions) &&
    engine.customerActions.length > 0 &&
    Array.isArray(engine.requiredIntegrations) &&
    engine.requiredIntegrations.every(item => typeof item === 'string' && item.trim().length > 0) &&
    engine.adapterReadiness &&
    engine.adapterReadiness.ready === true &&
    Array.isArray(engine.adapterReadiness.missing) &&
    engine.adapterReadiness.missing.length === 0
  );
}

module.exports = { isProductEngineRuntimeReady };
