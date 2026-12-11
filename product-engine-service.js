'use strict';

const { createProductEngineRecords } = require('./product-engine-records');
const { createProductEngineWorkflowHandlers } = require('./product-engine-workflow-handlers');
const { createProductEngineRuntime, assertSafePayload } = require('./product-engine-runtime');
const { isProductEngineRuntimeReady } = require('./product-engine-readiness');
const { createUniversalCapabilityAdapter } = require('./universal-capability-adapter');
const { listProductEngines } = require('./product-engine-registry');
const { inspectProductEngineDependencies } = require('./product-engine-adapter-contracts');
const STORE_BROWSE_ACCEPTANCE_EVIDENCE = Object.freeze(['test.store.telegram-postgres-acceptance']);
const { createStoreCatalog } = require('./store-catalog');
const { createStoreDashboardService } = require('./store-dashboard-service');
const { createRestaurantCatalog } = require('./restaurant-catalog');
const { createBookingCatalog } = require('./booking-catalog');
const { createServiceCatalog } = require('./service-catalog');
const { createMediaCatalog } = require('./media-catalog');
const { createTopupsCatalog } = require('./topups-catalog');
const { createManualPaymentCatalog } = require('./manual-payment-catalog');

const PRIVILEGED_ACTIONS = Object.freeze({
  approve_specification: 'custom',
  staff_reply: 'support'
});

function createProductEngineService({
  pool,
  adapters = {},
  authorizeOwner = null,
  authorizeStaff = null,
  localProviders = null,
  allowLocalSimulation = false,
  clock = () => Date.now(),
  engines
} = {}) {
  if (!pool || typeof pool.query !== 'function' ||
      typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool with query/connect is required.');
  }

  if (!adapters || typeof adapters !== 'object' || Array.isArray(adapters)) {
    throw new TypeError('Product-engine adapters must be an object.');
  }

  if (localProviders !== null) {
    if (allowLocalSimulation !== true || localProviders.mode !== 'local_simulation' ||
        !localProviders.adapters || typeof localProviders.adapters !== 'object' ||
        typeof localProviders.resolvePaymentWebhookContext !== 'function') {
      throw new Error('Local provider adapters require explicit local_simulation opt-in and a trusted webhook resolver.');
    }
    adapters = {
      ...localProviders.adapters,
      ...adapters,
      resolvePaymentWebhookContext: adapters.resolvePaymentWebhookContext ||
        localProviders.resolvePaymentWebhookContext
    };
  }
  const hasUnapprovedLocalAdapter = ['media', 'topups', 'booking', 'services', 'payments']
    .some(key => adapters[key]?.providerMode === 'local_simulation');
  if (hasUnapprovedLocalAdapter && allowLocalSimulation !== true) {
    throw new Error('Local simulation providers are disabled unless allowLocalSimulation is explicitly true.');
  }

  const definitions = engines || listProductEngines();
  if (!Array.isArray(definitions)) {
    throw new TypeError('Product engine definitions must be an array.');
  }

  const records = createProductEngineRecords({ pool });
  const storeCatalog = adapters.store || createStoreCatalog({ pool, authorizeOwner, clock });
  const storeDashboard = createStoreDashboardService({
    pool, records, catalog: storeCatalog, authorizeOwner, clock
  });
  const restaurantCatalog = adapters.restaurant || createRestaurantCatalog({ pool, records, authorizeOwner, clock });
  const bookingCatalog = createBookingCatalog({ pool, authorizeOwner, clock });
  const serviceCatalog = createServiceCatalog({ pool, authorizeOwner, authorizeStaff, clock });
  const mediaCatalog = createMediaCatalog({ pool, authorizeOwner, clock });
  const topupsCatalog = createTopupsCatalog({ pool, authorizeOwner, authorizeStaff, clock });
  const manualPaymentCatalog = createManualPaymentCatalog({ pool, records, authorizeOwner, authorizeStaff });
  const paymentAdapter = adapters.payments || manualPaymentCatalog;
  const paymentWebhookResolver = adapters.resolvePaymentWebhookContext ||
    (paymentAdapter === manualPaymentCatalog ? manualPaymentCatalog.resolveWebhookContext : null);
  const effectiveAdapters = Object.freeze({ ...adapters, payments: paymentAdapter,
    resolvePaymentWebhookContext: paymentWebhookResolver,
    topups: adapters.topups || topupsCatalog, media: adapters.media || mediaCatalog, store: storeCatalog, restaurant: restaurantCatalog, booking: adapters.booking || bookingCatalog, services: adapters.services || serviceCatalog });
  const engineDefinitions = definitions.map(engine => {
    const adapterReadiness = inspectProductEngineDependencies({
      productKey: engine?.productKey,
      adapters: effectiveAdapters,
      records,
      authorizeOwner,
      authorizeStaff
    });
    const capabilityReadiness = {};
    if (engine?.productKey === 'store' &&
        Array.isArray(engine.customerActions) &&
        engine.customerActions.includes('browse_products')) {
      const missing = !adapters.store && typeof effectiveAdapters.store?.listProducts === 'function'
        ? [] : ['verified_native_store_catalog'];
      capabilityReadiness.browse_products = Object.freeze({
        ready: missing.length === 0,
        missing: Object.freeze(missing),
        requiredIntegrations: Object.freeze(['project_scoped_store_catalog']),
        acceptanceEvidence: STORE_BROWSE_ACCEPTANCE_EVIDENCE
      });
    }
    return {
      ...engine,
      adapterReadiness,
      unresolvedIntegrations: [...adapterReadiness.missing],
      capabilityReadiness: Object.freeze(capabilityReadiness)
    };
  });
  const capabilityAdapter = createUniversalCapabilityAdapter({ engines: engineDefinitions });
  const handlers = createProductEngineWorkflowHandlers({
    pool,
    records,
    adapters: effectiveAdapters,
    authorizeOwner,
    authorizeStaff,
    clock
  });
  const runtime = createProductEngineRuntime({
    pool,
    handlers,
    engines: engineDefinitions
  });

  async function dispatchPrivileged({ context, productKey, action, payload = {} } = {}) {
    const expectedProduct = PRIVILEGED_ACTIONS[action];
    if (!expectedProduct || productKey !== expectedProduct) {
      throw new Error('Privileged product-engine action is not allowed.');
    }
    const projectId = String(context?.project?.id || '');
    const clientId = String(context?.tenant?.clientId || '');
    const tenantTelegramUserId = String(context?.tenant?.telegramUserId || '');
    const actorTelegramUserId = String(context?.actor?.telegramUserId || '');
    if (!/^\d+$/.test(projectId) || !/^\d+$/.test(clientId) ||
        !/^\d+$/.test(tenantTelegramUserId) || !/^\d+$/.test(actorTelegramUserId)) {
      throw new TypeError('Verified privileged project, tenant, and actor context is required.');
    }

    // Re-check the tenant/project tuple at the service boundary. The Telegram
    // adapter resolves it first, but this prevents callers from forging context.
    const ownership = await pool.query(`
      SELECT p.id AS project_id, p.client_id, c.telegram_user_id
      FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      WHERE p.id = $1 AND p.client_id = $2 AND c.telegram_user_id = $3
      LIMIT 1
    `, [projectId, clientId, tenantTelegramUserId]);
    if (ownership.rowCount !== 1 || !Array.isArray(ownership.rows) ||
        ownership.rows.length !== 1 ||
        String(ownership.rows[0].project_id || '') !== projectId ||
        String(ownership.rows[0].client_id || '') !== clientId ||
        String(ownership.rows[0].telegram_user_id || '') !== tenantTelegramUserId) {
      throw new Error('Privileged project tenant context could not be verified.');
    }

    const engine = engineDefinitions.find(item => item?.productKey === productKey);
    if (!engine || !Array.isArray(engine.privilegedActions) ||
        !engine.privilegedActions.includes(action)) {
      throw new Error('Privileged action is not declared by this product engine.');
    }
    // Specification approval is a human control-plane gate, not product execution.
    // The custom workflow independently verifies owner identity, submitted state,
    // and the specification digest before recording approval.
    if (action !== 'approve_specification' && !isProductEngineRuntimeReady(engine)) {
      throw new Error('Privileged product engine is not accepted for runtime execution.');
    }

    const handler = handlers[productKey];
    if (typeof handler !== 'function') throw new Error('Privileged workflow handler is unavailable.');
    const cleanContext = Object.freeze({
      tenant: Object.freeze({ clientId, telegramUserId: tenantTelegramUserId }),
      actor: Object.freeze({ telegramUserId: actorTelegramUserId }),
      project: Object.freeze({ id: projectId }),
      botId: context.botId == null ? null : String(context.botId)
    });
    return handler(Object.freeze({
      action,
      payload: assertSafePayload(payload),
      context: cleanContext
    }));
  }

  return Object.freeze({
    dispatch: runtime.dispatch,
    dispatchInternal: runtime.dispatchInternal,
    dispatchPrivileged,
    records,
    storeCatalog,
    storeDashboard,
    restaurantCatalog,
    bookingCatalog,
    serviceCatalog,
    mediaCatalog,
    topupsCatalog,
    manualPaymentCatalog,
    paymentMode: paymentAdapter.providerMode || 'external_provider',
    providerMode: allowLocalSimulation ? 'local_simulation' : 'external_only',
    productKeys: Object.freeze(Object.keys(handlers)),
    capabilityAdapter,
    engineReadiness: Object.freeze(engineDefinitions.map(engine => Object.freeze({
      productKey: engine.productKey,
      implementationStatus: engine.implementationStatus,
      acceptanceEvidence: engine.acceptanceEvidence,
      ready: isProductEngineRuntimeReady(engine),
      adapterReadiness: engine.adapterReadiness,
      unresolvedIntegrations: engine.unresolvedIntegrations,
      missing: engine.adapterReadiness.missing,
      capabilities: engine.capabilityReadiness
    })))
  });
}

module.exports = { PRIVILEGED_ACTIONS, createProductEngineService };
