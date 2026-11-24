'use strict';

/**
 * Required integrations describe the engine's capability surface. Actual
 * unresolved dependencies are derived from the canonical adapter manifest.
 * This prevents descriptive requirements from making a configured engine
 * permanently unready while preserving fail-closed dependency checks.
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
    engine.requiredIntegrations.length > 0 &&
    Array.isArray(engine.acceptanceEvidence) &&
    engine.acceptanceEvidence.length > 0 &&
    Array.isArray(engine.unresolvedIntegrations) &&
    engine.unresolvedIntegrations.length === 0 &&
    engine.adapterReadiness &&
    engine.adapterReadiness.ready === true &&
    Array.isArray(engine.adapterReadiness.missing) &&
    engine.adapterReadiness.missing.length === 0
  );
}

module.exports = { isProductEngineRuntimeReady };
