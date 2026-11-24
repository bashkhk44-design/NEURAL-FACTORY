'use strict';

const { createProductEngineRecords } = require('./product-engine-records');
const { createStoreCatalog } = require('./store-catalog');

const FULFILLMENT_TRANSITIONS = Object.freeze({
  paid: 'preparing',
  preparing: 'ready',
  ready: 'completed'
});

async function requireOwnerContext(context, authorizeOwner) {
  const projectId = String(context?.project?.id || '');
  const clientId = String(context?.tenant?.clientId || '');
  const tenantTelegramUserId = String(context?.tenant?.telegramUserId || '');
  const actorTelegramUserId = String(context?.actor?.telegramUserId || '');
  if (!/^\d+$/.test(projectId) || !/^\d+$/.test(clientId) ||
      !/^\d+$/.test(tenantTelegramUserId) || !/^\d+$/.test(actorTelegramUserId) ||
      typeof authorizeOwner !== 'function') {
    throw new Error('Store dashboard requires verified project-owner authorization.');
  }
  const authorized = await authorizeOwner({ context, actorTelegramUserId, projectId });
  if (authorized !== true) {
    throw new Error('Store dashboard requires verified project-owner authorization.');
  }
  return { projectId, clientId, tenantTelegramUserId, actorTelegramUserId };
}

function createStoreDashboardService({
  pool,
  records = null,
  catalog = null,
  authorizeOwner = null,
  clock = () => Date.now()
} = {}) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool with query/connect is required for the Store dashboard.');
  }
  if (typeof clock !== 'function') throw new TypeError('A Store dashboard clock is required.');
  const recordStore = records || createProductEngineRecords({ pool });
  const storeCatalog = catalog || createStoreCatalog({ pool, authorizeOwner, clock });

  async function assertOwner(context) {
    const owner = await requireOwnerContext(context, authorizeOwner);
    const result = await pool.query(`
      SELECT p.id
      FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      WHERE p.id = $1 AND p.client_id = $2
        AND c.telegram_user_id = $3
      LIMIT 1
    `, [owner.projectId, owner.clientId, owner.tenantTelegramUserId]);
    if (result.rowCount !== 1) {
      throw new Error('Store dashboard tenant ownership could not be verified.');
    }
    return owner;
  }

  async function getOverview({ context } = {}) {
    const owner = await assertOwner(context);
    const [products, orders] = await Promise.all([
      pool.query(`
        SELECT COUNT(*)::int AS total_products,
          COUNT(*) FILTER (WHERE is_active = TRUE)::int AS active_products,
          COALESCE(SUM(available_quantity), 0)::bigint AS stock_units
        FROM store_products
        WHERE project_id = $1 AND client_id = $2
      `, [owner.projectId, owner.clientId]),
      pool.query(`
        SELECT status, COUNT(*)::int AS count
        FROM product_engine_records
        WHERE project_id = $1 AND client_id = $2
          AND product_key = 'store' AND record_type = 'store_order'
        GROUP BY status
      `, [owner.projectId, owner.clientId])
    ]);
    const orderCounts = Object.fromEntries(orders.rows.map(row => [row.status, Number(row.count)]));
    return {
      products: {
        total: Number(products.rows[0]?.total_products || 0),
        active: Number(products.rows[0]?.active_products || 0),
        stockUnits: Number(products.rows[0]?.stock_units || 0)
      },
      orders: orderCounts,
      totalOrders: Object.values(orderCounts).reduce((sum, value) => sum + value, 0)
    };
  }

  async function listProducts({ context, limit = 100 } = {}) {
    await assertOwner(context);
    return storeCatalog.listAdminProducts({ context, limit });
  }

  async function createProduct(input = {}) {
    await assertOwner(input.context);
    return storeCatalog.createProduct(input);
  }

  async function updateProduct(input = {}) {
    await assertOwner(input.context);
    return storeCatalog.updateProduct(input);
  }

  async function adjustStock(input = {}) {
    await assertOwner(input.context);
    return storeCatalog.adjustStock(input);
  }

  async function listOrders({ context, status = null, limit = 50 } = {}) {
    await assertOwner(context);
    const recordsList = await recordStore.list({
      context,
      productKey: 'store',
      recordType: 'store_order',
      status,
      limit
    });
    return recordsList.map(record => {
      const quote = record.result?.quote || record.result?.order?.quote || {};
      return {
        orderId: String(record.id),
        status: record.status,
        customerTelegramUserId: String(record.payload?.customerTelegramUserId || ''),
        itemCount: Array.isArray(record.payload?.items) ? record.payload.items.length : 0,
        amountMinor: Number.isSafeInteger(Number(quote.amountMinor)) ? Number(quote.amountMinor) : null,
        currency: /^[A-Z]{3}$/.test(String(quote.currency || '')) ? quote.currency : null,
        createdAt: record.created_at,
        updatedAt: record.updated_at
      };
    });
  }

  async function transitionFulfillment({ context, orderId, toStatus } = {}) {
    await assertOwner(context);
    const target = String(toStatus || '');
    if (!Object.hasOwn(FULFILLMENT_TRANSITIONS, target === 'preparing' ? 'paid'
      : target === 'ready' ? 'preparing'
        : target === 'completed' ? 'ready' : '')) {
      throw new TypeError('Unsupported Store fulfillment transition.');
    }
    const record = await recordStore.get({ context, productKey: 'store', recordId: orderId });
    if (!record || record.record_type !== 'store_order') {
      throw new Error('Store order was not found in this project.');
    }
    const expectedFrom = Object.keys(FULFILLMENT_TRANSITIONS)
      .find(status => FULFILLMENT_TRANSITIONS[status] === target);
    if (!expectedFrom || record.status !== expectedFrom) {
      throw new Error('Store order is not in the required fulfillment state.');
    }
    const result = {
      ...(record.result || {}),
      fulfillment: {
        status: target,
        updatedAt: new Date(clock()).toISOString(),
        updatedBy: String(context.actor.telegramUserId)
      }
    };
    return recordStore.transition({
      context,
      productKey: 'store',
      recordId: String(record.id),
      fromStatuses: [expectedFrom],
      toStatus: target,
      result,
      expectedUpdatedAt: record.updated_at
    });
  }

  return Object.freeze({
    getOverview,
    listProducts,
    createProduct,
    updateProduct,
    adjustStock,
    listOrders,
    transitionFulfillment
  });
}

module.exports = { FULFILLMENT_TRANSITIONS, createStoreDashboardService };
