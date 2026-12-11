'use strict';

function isProductEngineCapabilityReady(engine, action) {
  if (!engine || typeof engine !== 'object' ||
      !Array.isArray(engine.customerActions) ||
      !engine.customerActions.includes(String(action))) return false;
  const readiness = engine.capabilityReadiness?.[String(action)];
  return Boolean(
    readiness &&
    readiness.ready === true &&
    Array.isArray(readiness.missing) &&
    readiness.missing.length === 0 &&
    Array.isArray(readiness.acceptanceEvidence) &&
    readiness.acceptanceEvidence.length > 0
  );
}

module.exports = { isProductEngineCapabilityReady };
