'use strict';

const crypto = require('node:crypto');

const CODE = /^[A-Za-z0-9_-]{1,80}$/;
const KEY = /^[A-Za-z0-9_-]{8,120}$/;
const QUOTE_TTL_MS = 5 * 60 * 1000;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const ORDER_TRANSITIONS = Object.freeze({
  accepted: ['preparing', 'rejected', 'cancelled'],
  preparing: ['ready'],
  ready: ['completed']
});

function tenantOf(context) {
  const projectId = String(context?.project?.id || '');
  const clientId = String(context?.tenant?.clientId || '');
  const telegramUserId = String(context?.tenant?.telegramUserId || '');
  if (!/^\d+$/.test(projectId) || !/^\d+$/.test(clientId) || !/^\d+$/.test(telegramUserId)) {
    throw new TypeError('Verified project and tenant context is required.');
  }
  return { projectId, clientId, telegramUserId };
}

async function ownerOf(context, authorizeOwner) {
  const tenant = tenantOf(context);
  const actorTelegramUserId = String(context?.actor?.telegramUserId || '');
  if (!/^\d+$/.test(actorTelegramUserId) || typeof authorizeOwner !== 'function' ||
      await authorizeOwner({ context, actorTelegramUserId, projectId: tenant.projectId }) !== true) {
    throw new Error('Restaurant menu administration requires verified owner authorization.');
  }
  return { ...tenant, actorTelegramUserId };
}

function validateItems(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 30) {
    throw new TypeError('A restaurant order must contain 1 to 30 distinct menu items.');
  }
  const seen = new Set();
  return items.map(item => {
    const itemId = String(item?.itemId || '');
    const quantity = Number(item?.quantity);
    if (!CODE.test(itemId) || seen.has(itemId) ||
        !Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
      throw new TypeError('Restaurant order contains an invalid or duplicate menu item.');
    }
    seen.add(itemId);
    return { itemId, quantity };
  });
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  }
  return value;
}

function hash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(stable(value)), 'utf8').digest('hex');
}

function buildQuote(items, rows, expiresAt) {
  const byId = new Map(rows.map(row => [row.item_code, row]));
  let currency = null;
  let amountMinor = 0;
  const quotedItems = items.map(item => {
    const menuItem = byId.get(item.itemId);
    if (!menuItem || menuItem.available !== true || menuItem.is_active !== true) {
      throw new Error('A requested restaurant menu item is unavailable.');
    }
    const unitAmountMinor = Number(menuItem.price_minor);
    if (!Number.isSafeInteger(unitAmountMinor) || unitAmountMinor <= 0 ||
        !/^[A-Z]{3}$/.test(String(menuItem.currency || ''))) {
      throw new Error('Restaurant menu pricing is invalid.');
    }
    if (currency !== null && currency !== menuItem.currency) {
      throw new Error('A restaurant order cannot mix currencies.');
    }
    currency = menuItem.currency;
    const lineAmountMinor = unitAmountMinor * item.quantity;
    if (!Number.isSafeInteger(lineAmountMinor) || !Number.isSafeInteger(amountMinor + lineAmountMinor)) {
      throw new RangeError('Restaurant order total exceeds the supported amount range.');
    }
    amountMinor += lineAmountMinor;
    return {
      itemId: menuItem.item_code,
      title: menuItem.title,
      quantity: item.quantity,
      unitAmountMinor,
      lineAmountMinor
    };
  });
  if (byId.size !== items.length) throw new Error('Restaurant menu returned an unexpected item set.');
  return { items: quotedItems, amountMinor, currency, expiresAt: new Date(expiresAt).toISOString() };
}

function createRestaurantCatalog({ pool, records, authorizeOwner = null, clock = () => Date.now() } = {}) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool with query/connect is required for the restaurant catalog.');
  }
  if (!records || ['get', 'transition'].some(method => typeof records[method] !== 'function')) {
    throw new TypeError('The shared product-engine records repository is required.');
  }
  if (typeof clock !== 'function') throw new TypeError('A restaurant catalog clock is required.');

  async function assertProjectOwner(context) {
    const owner = await ownerOf(context, authorizeOwner);
    const result = await pool.query(`
      SELECT p.id
      FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      WHERE p.id = $1 AND p.client_id = $2 AND c.telegram_user_id = $3
      LIMIT 1
    `, [owner.projectId, owner.clientId, owner.telegramUserId]);
    if (result.rowCount !== 1) throw new Error('Restaurant project ownership could not be verified.');
    return owner;
  }

  async function createMenuItem({ context, itemId, title, description = '', category = '', priceMinor, currency, available = true } = {}) {
    const owner = await assertProjectOwner(context);
    const code = String(itemId || '');
    const cleanTitle = String(title || '').trim();
    const cleanDescription = String(description || '').trim();
    const cleanCategory = String(category || '').trim();
    const amount = Number(priceMinor);
    const money = String(currency || '');
    if (!CODE.test(code) || !cleanTitle || cleanTitle.length > 120 ||
        cleanDescription.length > 300 || cleanCategory.length > 60 ||
        !Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_SAFE ||
        !/^[A-Z]{3}$/.test(money) || typeof available !== 'boolean') {
      throw new TypeError('Restaurant menu item fields are invalid.');
    }
    const result = await pool.query(`
      INSERT INTO restaurant_menu_items
        (project_id, client_id, item_code, title, description, category, price_minor, currency, available)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING item_code AS "itemId", title, description, category,
        price_minor AS "priceMinor", currency, available
    `, [owner.projectId, owner.clientId, code, cleanTitle, cleanDescription, cleanCategory, amount, money, available]);
    return { ...result.rows[0], priceMinor: Number(result.rows[0].priceMinor) };
  }

  async function updateMenuItem({ context, itemId, title, description, category, priceMinor, currency, available, isActive } = {}) {
    const owner = await assertProjectOwner(context);
    const code = String(itemId || '');
    if (!CODE.test(code)) throw new TypeError('Restaurant menu item ID is invalid.');
    if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.trim().length > 120)) throw new TypeError('Restaurant menu title is invalid.');
    if (description !== undefined && (typeof description !== 'string' || description.length > 300)) throw new TypeError('Restaurant menu description is invalid.');
    if (category !== undefined && (typeof category !== 'string' || category.length > 60)) throw new TypeError('Restaurant menu category is invalid.');
    if (priceMinor !== undefined && (!Number.isSafeInteger(priceMinor) || priceMinor <= 0 || priceMinor > MAX_SAFE)) throw new TypeError('Restaurant menu price is invalid.');
    if (currency !== undefined && !/^[A-Z]{3}$/.test(String(currency))) throw new TypeError('Restaurant menu currency is invalid.');
    if (available !== undefined && typeof available !== 'boolean') throw new TypeError('Restaurant availability is invalid.');
    if (isActive !== undefined && typeof isActive !== 'boolean') throw new TypeError('Restaurant active state is invalid.');
    const result = await pool.query(`
      UPDATE restaurant_menu_items
      SET title = COALESCE($4, title), description = COALESCE($5, description),
          category = COALESCE($6, category), price_minor = COALESCE($7, price_minor),
          currency = COALESCE($8, currency), available = COALESCE($9, available),
          is_active = COALESCE($10, is_active), updated_at = NOW()
      WHERE project_id = $1 AND client_id = $2 AND item_code = $3
      RETURNING item_code AS "itemId", title, description, category,
        price_minor AS "priceMinor", currency, available, is_active AS "isActive"
    `, [owner.projectId, owner.clientId, code,
      title === undefined ? null : title.trim(),
      description === undefined ? null : description,
      category === undefined ? null : category,
      priceMinor === undefined ? null : priceMinor,
      currency === undefined ? null : currency,
      available === undefined ? null : available,
      isActive === undefined ? null : isActive]);
    if (!result.rowCount) throw new Error('Restaurant menu item was not found in this project.');
    return { ...result.rows[0], priceMinor: Number(result.rows[0].priceMinor) };
  }

  async function listMenu({ context, query = '' } = {}) {
    const tenant = tenantOf(context);
    const cleanQuery = typeof query === 'string' ? query.trim().slice(0, 80) : '';
    const result = await pool.query(`
      SELECT m.item_code AS "itemId", m.title, m.description, m.category,
        m.price_minor AS "priceMinor", m.currency, m.available
      FROM restaurant_menu_items m
      JOIN clients c ON c.id = m.client_id
      WHERE m.project_id = $1 AND m.client_id = $2 AND c.telegram_user_id = $4
        AND m.is_active = TRUE
        AND ($3::text = '' OR m.title ILIKE '%' || $3 || '%' OR m.category ILIKE '%' || $3 || '%')
      ORDER BY m.category, m.title, m.item_code
      LIMIT 100
    `, [tenant.projectId, tenant.clientId, cleanQuery, tenant.telegramUserId]);
    return result.rows.map(row => ({ ...row, priceMinor: Number(row.priceMinor) }));
  }

  async function quoteOrder({ context, orderId, items, fulfillment, note = '', idempotencyKey } = {}) {
    const tenant = tenantOf(context);
    const cleanItems = validateItems(items);
    const cleanFulfillment = String(fulfillment || '');
    const cleanNote = String(note || '');
    const key = String(idempotencyKey || '');
    if (!['pickup', 'delivery', 'dine_in'].includes(cleanFulfillment) ||
        cleanNote.length > 500 || !KEY.test(key)) {
      throw new TypeError('Restaurant quote request is invalid.');
    }
    const request = { items: cleanItems, fulfillment: cleanFulfillment, note: cleanNote };
    const requestHash = hash(request);
    const order = await getOrderRecord({ context, orderId, idempotencyKey: key });
    if (!['quoting', 'quote_reconciliation_required'].includes(order.status) ||
        hash(order.payload) !== requestHash) {
      throw new Error('Restaurant quote does not match its owned order record.');
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query(`
        SELECT q.request_hash, q.quote
        FROM restaurant_order_quotes q
        JOIN clients c ON c.id = q.client_id
        WHERE q.project_id = $1 AND q.client_id = $2 AND q.idempotency_key = $3
          AND c.telegram_user_id = $4 AND q.order_record_id = $5
        FOR UPDATE OF q
      `, [tenant.projectId, tenant.clientId, key, tenant.telegramUserId, order.id]);
      if (existing.rowCount) {
        if (existing.rows[0].request_hash !== requestHash) throw new Error('Restaurant quote idempotency key was reused with different order contents.');
        await client.query('COMMIT');
        return existing.rows[0].quote;
      }
      const result = await client.query(`
        SELECT m.item_code, m.title, m.price_minor, m.currency, m.available, m.is_active
        FROM restaurant_menu_items m
        JOIN clients c ON c.id = m.client_id
        WHERE m.project_id = $1 AND m.client_id = $2 AND c.telegram_user_id = $4
          AND m.item_code = ANY($3::text[])
        ORDER BY m.item_code
        FOR SHARE OF m
      `, [tenant.projectId, tenant.clientId, cleanItems.map(item => item.itemId), tenant.telegramUserId]);
      if (result.rowCount !== cleanItems.length) throw new Error('A requested restaurant menu item is unavailable.');
      const quote = buildQuote(cleanItems, result.rows, clock() + QUOTE_TTL_MS);
      const inserted = await client.query(`
        INSERT INTO restaurant_order_quotes
          (project_id, client_id, order_record_id, idempotency_key, request_hash, quote, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::timestamptz)
        ON CONFLICT (project_id, idempotency_key) DO NOTHING
        RETURNING quote
      `, [tenant.projectId, tenant.clientId, order.id, key, requestHash, JSON.stringify(quote), quote.expiresAt]);
      if (inserted.rowCount) {
        await client.query('COMMIT');
        return inserted.rows[0].quote;
      }
      const raced = await client.query(`
        SELECT q.request_hash, q.quote
        FROM restaurant_order_quotes q
        JOIN clients c ON c.id = q.client_id
        WHERE q.project_id = $1 AND q.client_id = $2 AND q.idempotency_key = $3
          AND c.telegram_user_id = $4 AND q.order_record_id = $5
        FOR UPDATE OF q
      `, [tenant.projectId, tenant.clientId, key, tenant.telegramUserId, order.id]);
      if (!raced.rowCount || raced.rows[0].request_hash !== requestHash) {
        throw new Error('Restaurant quote idempotency key was reused with different order contents.');
      }
      await client.query('COMMIT');
      return raced.rows[0].quote;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }

  async function getQuoteStatus({ context, orderId, idempotencyKey } = {}) {
    const tenant = tenantOf(context);
    const key = String(idempotencyKey || '');
    if (!KEY.test(key) || !/^\d+$/.test(String(orderId || ''))) throw new TypeError('Restaurant quote lookup identity is invalid.');
    const order = await getOrderRecord({ context, orderId, idempotencyKey: key });
    if (!['quoting', 'quote_reconciliation_required'].includes(order.status)) {
      throw new Error('Restaurant quote lookup does not match an active quote order.');
    }
    const result = await pool.query(`
      SELECT q.quote, q.expires_at
      FROM restaurant_order_quotes q
      JOIN clients c ON c.id = q.client_id
      WHERE q.project_id = $1 AND q.client_id = $2 AND q.idempotency_key = $3
        AND c.telegram_user_id = $4 AND q.order_record_id = $5
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, key, tenant.telegramUserId, order.id]);
    if (!result.rowCount) return { status: 'not_found' };
    if (Date.parse(result.rows[0].expires_at) <= clock()) return { status: 'expired' };
    return { status: 'quoted', quote: result.rows[0].quote };
  }

  async function getOrderRecord({ context, orderId, idempotencyKey } = {}) {
    const tenant = tenantOf(context);
    const id = String(orderId || '');
    if (!/^\d+$/.test(id)) throw new TypeError('Restaurant order ID is invalid.');
    const result = await pool.query(`
      SELECT r.id, r.idempotency_key, r.status, r.payload
      FROM product_engine_records r
      JOIN clients c ON c.id = r.client_id
      WHERE r.id = $1 AND r.project_id = $2 AND r.client_id = $3
        AND c.telegram_user_id = $4
        AND r.product_key = 'restaurant' AND r.record_type = 'restaurant_order'
    `, [id, tenant.projectId, tenant.clientId, tenant.telegramUserId]);
    if (!result.rowCount || (idempotencyKey && result.rows[0].idempotency_key !== idempotencyKey)) {
      throw new Error('Restaurant order was not found in this project.');
    }
    return result.rows[0];
  }

  async function submitOrder({ context, orderId, idempotencyKey } = {}) {
    const record = await getOrderRecord({ context, orderId, idempotencyKey });
    if (!['submitting', 'status_reconciliation_required', 'accepted', 'preparing', 'ready', 'completed'].includes(record.status)) {
      throw new Error('Restaurant order is not eligible for internal acceptance.');
    }
    return { status: 'accepted', restaurantReference: 'internal-restaurant-' + String(record.id) };
  }

  async function getOrderStatus({ context, orderId, idempotencyKey } = {}) {
    const record = await getOrderRecord({ context, orderId, idempotencyKey });
    if (['submitting', 'status_reconciliation_required'].includes(record.status)) {
      return { status: 'accepted', restaurantReference: 'internal-restaurant-' + String(record.id) };
    }
    if (['cancelling', 'cancellation_reconciliation_required'].includes(record.status)) {
      return { status: 'cancelled', restaurantReference: 'internal-restaurant-' + String(record.id) };
    }
    if (['accepted', 'preparing', 'ready', 'completed', 'rejected', 'cancelled', 'cancellation_rejected'].includes(record.status)) {
      return { status: record.status, restaurantReference: 'internal-restaurant-' + String(record.id) };
    }
    return { status: 'pending' };
  }

  async function cancelOrder({ context, orderId, restaurantReference, idempotencyKey } = {}) {
    const record = await getOrderRecord({ context, orderId });
    const expectedReference = 'internal-restaurant-' + String(record.id);
    if (restaurantReference !== expectedReference) {
      throw new Error('Restaurant cancellation reference does not match the owned order.');
    }
    if (idempotencyKey !== 'cancel_' + String(record.id) ||
        !['cancelling', 'cancellation_reconciliation_required'].includes(record.status)) {
      throw new Error('Restaurant order is not eligible for internal cancellation.');
    }
    return { status: 'cancelled', restaurantReference: expectedReference };
  }

  async function updateOrderStatus({ context, orderId, status, reason = '' } = {}) {
    const owner = await assertProjectOwner(context);
    const id = String(orderId || '');
    if (!/^\d+$/.test(id) || !['preparing', 'ready', 'completed', 'rejected', 'cancelled'].includes(status)) {
      throw new TypeError('Restaurant order status update is invalid.');
    }
    const record = await records.get({ context, productKey: 'restaurant', recordId: id });
    if (!record || record.record_type !== 'restaurant_order') throw new Error('Restaurant order was not found in this project.');
    const allowed = ORDER_TRANSITIONS[record.status] || [];
    if (!allowed.includes(status)) throw new Error('Restaurant order cannot move from ' + record.status + ' to ' + status + '.');
    const result = { ...(record.result || {}), staffUpdatedBy: owner.actorTelegramUserId };
    if (status === 'rejected') result.rejectionReason = String(reason || '').slice(0, 300);
    return records.transition({
      context, productKey: 'restaurant', recordId: id,
      fromStatuses: [record.status], toStatus: status, result
    });
  }

  return Object.freeze({
    createMenuItem, updateMenuItem, listMenu, quoteOrder, getQuoteStatus,
    submitOrder, getOrderStatus, cancelOrder, updateOrderStatus
  });
}

module.exports = { createRestaurantCatalog, validateRestaurantMenuItems: validateItems };
