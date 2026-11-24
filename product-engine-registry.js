'use strict';

const engines = [
  require('./product-engines/media'), require('./product-engines/topups'),
  // games is intentionally disabled; its contract and runtime files are retained for possible future reactivation.
  require('./product-engines/store'),
  require('./product-engines/restaurant'), require('./product-engines/booking'),
  require('./product-engines/services'), require('./product-engines/support'),
  require('./product-engines/payments'), require('./product-engines/custom')
];
const byKey = new Map(engines.map(engine => [engine.productKey, engine]));
if (byKey.size !== engines.length) throw new Error('Duplicate product engine key detected.');
function listProductEngines() {
  return engines.map(engine => ({
    ...engine,
    customerFlows: [...engine.customerFlows],
    customerActions: [...engine.customerActions],
    privilegedActions: [...engine.privilegedActions],
    internalActions: [...engine.internalActions],
    requiredIntegrations: [...engine.requiredIntegrations],
    safetyRules: [...engine.safetyRules]
  }));
}
function getProductEngine(productKey) { return byKey.get(String(productKey)) || null; }
module.exports = { listProductEngines, getProductEngine };
