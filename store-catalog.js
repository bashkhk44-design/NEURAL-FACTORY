'use strict';

const crypto = require('node:crypto');

const CODE = /^[A-Za-z0-9_-]{1,80}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,120}$/;
const MAX_ITEMS = 20;
const QUOTE_TTL_MS = 5 * 60 * 1000;

function tenantOf(context) {
  const projectId = String(context?.project?.id || '');
  const clientId = String(context?.tenant?.clientId || '');
  const telegramUserId = String(context?.tenant?.telegramUserId || '');
  if (!/^\d+$/.test(projectId) || !/^\d+$/.test(clientId) || !/^\d+$/.test(telegramUserId)) {
    throw new TypeError('Verified project and tenant context is required.');
  }
  return { projectId, clientId, telegramUserId };
}

function cartScopeOf(context) {
  const tenant = tenantOf(context);
  const shopperTelegramUserId = String(context?.actor?.telegramUserId || '');
  const botId = String(context?.botId || '');
  if (!/^\d+$/.test(shopperTelegramUserId) || !/^\d+$/.test(botId)) {
    throw new TypeError('Verified customer Telegram actor and active bot context is required for the cart.');
  }
  return { projectId: tenant.projectId, clientId: tenant.clientId, shopperTelegramUserId, botId };
}

async function requireOwner(context, authorizeOwner) {
  const tenant = tenantOf(context);
  const actorTelegramUserId = String(context?.actor?.telegramUserId || '');
  if (!/^\d+$/.test(actorTelegramUserId) || typeof authorizeOwner !== 'function' ||
      await authorizeOwner({ context, actorTelegramUserId, projectId: tenant.projectId }) !== true) {
    throw new Error('Store catalog administration requires verified owner authorization.');
  }
  return { ...tenant, actorTelegramUserId };
}

function validateItems(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_ITEMS) {
    throw new TypeError('Store cart must contain between 1 and 20 products.');
  }
  const seen = new Set();
  return items.map(item => {
    const productId = String(item?.productId || '');
    const quantity = Number(item?.quantity);
    if (!CODE.test(productId) || seen.has(productId) ||
        !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      throw new TypeError('Store cart contains an invalid or duplicate product.');
    }
    seen.add(productId);
    return { productId, quantity };
  });
}

function validateIdempotencyKey(value) {
  const key = String(value || '');
  if (!IDEMPOTENCY_KEY.test(key)) throw new TypeError('A valid store idempotency key is required.');
  return key;
}

function requestHash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function quoteFromRows(items, rows, expiresAt) {
  const byCode = new Map(rows.map(row => [row.product_code, row]));
  let currency = null;
  let amountMinor = 0;
  const quotedItems = items.map(item => {
    const product = byCode.get(item.productId);
    if (!product || product.is_active !== true) {
      throw new Error('A requested store product is unavailable.');
    }
    const unitAmountMinor = Number(product.price_minor);
    if (!Number.isSafeInteger(unitAmountMinor) || unitAmountMinor <= 0 ||
        !/^[A-Z]{3}$/.test(String(product.currency || ''))) {
      throw new Error('Store product pricing is invalid.');
    }
    if (currency !== null && currency !== product.currency) {
      throw new Error('A single store checkout cannot mix currencies.');
    }
    currency = product.currency;
    const lineAmountMinor = unitAmountMinor * item.quantity;
    if (!Number.isSafeInteger(lineAmountMinor) ||
        !Number.isSafeInteger(amountMinor + lineAmountMinor)) {
      throw new RangeError('Store checkout total exceeds the supported amount range.');
    }
    amountMinor += lineAmountMinor;
    return {
      productId: product.product_code,
      title: product.title,
      quantity: item.quantity,
      unitAmountMinor,
      lineAmountMinor
    };
  });
  if (byCode.size !== items.length) throw new Error('Store catalog returned an unexpected product set.');
  return {
    items: quotedItems,
    amountMinor,
    currency,
    expiresAt: new Date(expiresAt).toISOString()
  };
}

function createStoreCatalog({ pool, authorizeOwner = null, clock = () => Date.now() } = {}) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool with query/connect is required for the store catalog.');
  }
  if (typeof clock !== 'function') throw new TypeError('A store catalog clock is required.');

  async function assertProjectOwner(context) {
    const owner = await requireOwner(context, authorizeOwner);
    const result = await pool.query(`
      SELECT p.id
      FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      WHERE p.id = $1 AND p.client_id = $2 AND c.telegram_user_id = $3
      LIMIT 1
    `, [owner.projectId, owner.clientId, owner.telegramUserId]);
    if (result.rowCount !== 1) throw new Error('Store catalog project ownership could not be verified.');
    return owner;
  }

  async function createProduct({ context, productId, title, description = '', priceMinor, currency, stockQuantity = 0 } = {}) {
    const owner = await assertProjectOwner(context);
    const code = String(productId || '');
    const cleanTitle = String(title || '').trim();
    const cleanDescription = String(description || '').trim();
    const amount = Number(priceMinor);
    const stock = Number(stockQuantity);
    const money = String(currency || '');
    if (!CODE.test(code) || !cleanTitle || cleanTitle.length > 120 ||
        cleanDescription.length > 500 || !Number.isSafeInteger(amount) || amount < 0 ||
        !/^[A-Z]{3}$/.test(money) || !Number.isInteger(stock) || stock < 0 || stock > 100000000) {
      throw new TypeError('Store product fields are invalid.');
    }
    const inserted = await pool.query(`
      INSERT INTO store_products
        (project_id, client_id, product_code, title, description, price_minor, currency, available_quantity)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING product_code AS "productId", title, description,
        price_minor AS "priceMinor", currency, available_quantity AS "availableQuantity",
        is_active AS "isActive"
    `, [owner.projectId, owner.clientId, code, cleanTitle, cleanDescription, amount, money, stock]);
    return inserted.rows[0];
  }

  async function updateProduct({ context, productId, title, description, priceMinor, currency, isActive } = {}) {
    const owner = await assertProjectOwner(context);
    const code = String(productId || '');
    if (!CODE.test(code)) throw new TypeError('Store product ID is invalid.');
    if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.trim().length > 120)) {
      throw new TypeError('Store product title is invalid.');
    }
    if (description !== undefined && (typeof description !== 'string' || description.length > 500)) {
      throw new TypeError('Store product description is invalid.');
    }
    if (priceMinor !== undefined && (!Number.isSafeInteger(priceMinor) || priceMinor < 0)) {
      throw new TypeError('Store product price is invalid.');
    }
    if (currency !== undefined && !/^[A-Z]{3}$/.test(String(currency))) {
      throw new TypeError('Store product currency is invalid.');
    }
    if (isActive !== undefined && typeof isActive !== 'boolean') {
      throw new TypeError('Store product active state is invalid.');
    }
    const changed = await pool.query(`
      UPDATE store_products
      SET title = COALESCE($4, title),
          description = COALESCE($5, description),
          price_minor = COALESCE($6, price_minor),
          currency = COALESCE($7, currency),
          is_active = COALESCE($8, is_active),
          updated_at = NOW()
      WHERE project_id = $1 AND client_id = $2 AND product_code = $3
      RETURNING product_code AS "productId", title, description,
        price_minor AS "priceMinor", currency, available_quantity AS "availableQuantity",
        is_active AS "isActive"
    `, [owner.projectId, owner.clientId, code,
      title === undefined ? null : title.trim(),
      description === undefined ? null : description,
      priceMinor === undefined ? null : priceMinor,
      currency === undefined ? null : currency,
      isActive === undefined ? null : isActive]);
    if (!changed.rowCount) throw new Error('Store product was not found in this project.');
    return changed.rows[0];
  }

  async function adjustStock({ context, productId, delta } = {}) {
    const owner = await assertProjectOwner(context);
    const code = String(productId || '');
    if (!CODE.test(code) || !Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 100000000) {
      throw new TypeError('Store stock adjustment is invalid.');
    }
    const changed = await pool.query(`
      UPDATE store_products
      SET available_quantity = available_quantity + $4, updated_at = NOW()
      WHERE project_id = $1 AND client_id = $2 AND product_code = $3
        AND available_quantity + $4 >= 0
      RETURNING product_code AS "productId", available_quantity AS "availableQuantity"
    `, [owner.projectId, owner.clientId, code, delta]);
    if (!changed.rowCount) throw new Error('Store product was not found or stock cannot become negative.');
    return changed.rows[0];
  }

  async function listProducts({ context, query = '' } = {}) {
    const tenant = tenantOf(context);
    const cleanQuery = typeof query === 'string' ? query.trim().slice(0, 80) : '';
    const result = await pool.query(`
      SELECT p.product_code AS "productId", p.title, p.description,
        p.price_minor AS "priceMinor", p.currency,
        (p.available_quantity > 0) AS "inStock"
      FROM store_products p
      JOIN clients c ON c.id = p.client_id
      WHERE p.project_id = $1 AND p.client_id = $2 AND c.telegram_user_id = $4
        AND p.is_active = TRUE
        AND ($3::text = '' OR p.title ILIKE '%' || $3 || '%' OR p.product_code ILIKE '%' || $3 || '%')
      ORDER BY p.title, p.product_code
      LIMIT 50
    `, [tenant.projectId, tenant.clientId, cleanQuery, tenant.telegramUserId]);
    return result.rows.map(row => ({ ...row, priceMinor: Number(row.priceMinor) }));
  }
  async function listAdminProducts({ context, limit = 100 } = {}) {
    const owner = await assertProjectOwner(context);
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(200, limit)) : 100;
    const result = await pool.query(`
      SELECT product_code AS "productId", title, description,
        price_minor AS "priceMinor", currency,
        available_quantity AS "availableQuantity", is_active AS "isActive",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM store_products
      WHERE project_id = $1 AND client_id = $2
      ORDER BY updated_at DESC, product_code ASC
      LIMIT $3
    `, [owner.projectId, owner.clientId, boundedLimit]);
    return result.rows.map(row => ({
      ...row,
      priceMinor: Number(row.priceMinor),
      availableQuantity: Number(row.availableQuantity)
    }));
  }

  function normalizeCartItems(value) {
    if (!Array.isArray(value) || value.length > MAX_ITEMS) {
      throw new TypeError('Stored store cart is invalid.');
    }
    const seen = new Set();
    return value.map(item => {
      const productId = String(item?.productId || '');
      const quantity = Number(item?.quantity);
      if (!CODE.test(productId) || seen.has(productId) ||
          !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
        throw new TypeError('Stored store cart contains an invalid item.');
      }
      seen.add(productId);
      return { productId, quantity };
    });
  }

  async function getCart({ context } = {}) {
    const tenant = cartScopeOf(context);
    const result = await pool.query(`
      SELECT cart.items, cart.revision, cart.updated_at
      FROM store_customer_carts cart
      JOIN telegram_bots b
        ON b.id = $4 AND b.project_id = cart.project_id
       AND b.client_id = cart.client_id AND b.active = TRUE
      WHERE cart.project_id = $1 AND cart.client_id = $2
        AND cart.telegram_user_id = $3 AND cart.bot_id = $4
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, tenant.shopperTelegramUserId, tenant.botId]);
    if (!result.rowCount) return { items: [], revision: 0, updatedAt: null };
    return {
      items: normalizeCartItems(result.rows[0].items),
      revision: Number(result.rows[0].revision),
      updatedAt: result.rows[0].updated_at
    };
  }

  async function setCartItem({ context, productId, quantity } = {}) {
    const tenant = cartScopeOf(context);
    const code = String(productId || '');
    if (!CODE.test(code) || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      throw new TypeError('Store cart item is invalid.');
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const product = await client.query(`
        SELECT p.product_code
        FROM store_products p
        JOIN telegram_bots b
          ON b.id = $4 AND b.project_id = p.project_id
         AND b.client_id = p.client_id AND b.active = TRUE
        WHERE p.project_id = $1 AND p.client_id = $2
          AND p.product_code = $3 AND p.is_active = TRUE
      `, [tenant.projectId, tenant.clientId, code, tenant.botId]);
      if (!product.rowCount) throw new Error('Store product is unavailable in this customer project.');
      await client.query(`
        INSERT INTO store_customer_carts (bot_id, project_id, client_id, telegram_user_id, items)
        VALUES ($4, $1, $2, $3, '[]'::jsonb)
        ON CONFLICT (bot_id, telegram_user_id) DO NOTHING
      `, [tenant.projectId, tenant.clientId, tenant.shopperTelegramUserId, tenant.botId]);
      const current = await client.query(`
        SELECT items, revision
        FROM store_customer_carts
        WHERE project_id = $1 AND client_id = $2 AND telegram_user_id = $3 AND bot_id = $4
        FOR UPDATE
      `, [tenant.projectId, tenant.clientId, tenant.shopperTelegramUserId, tenant.botId]);
      if (current.rowCount !== 1) throw new Error('Customer cart could not be locked.');
      const items = normalizeCartItems(current.rows[0].items);
      const index = items.findIndex(item => item.productId === code);
      if (index >= 0) items[index] = { productId: code, quantity };
      else {
        if (items.length >= MAX_ITEMS) throw new RangeError('Store cart cannot contain more than 20 products.');
        items.push({ productId: code, quantity });
      }
      const updated = await client.query(`
        UPDATE store_customer_carts
        SET items = $4::jsonb, revision = revision + 1, updated_at = NOW()
        WHERE project_id = $1 AND client_id = $2 AND telegram_user_id = $3 AND bot_id = $5
        RETURNING items, revision, updated_at
      `, [tenant.projectId, tenant.clientId, tenant.shopperTelegramUserId, JSON.stringify(items), tenant.botId]);
      await client.query('COMMIT');
      return {
        items: normalizeCartItems(updated.rows[0].items),
        revision: Number(updated.rows[0].revision),
        updatedAt: updated.rows[0].updated_at
      };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }

  async function removeCartItem({ context, productId } = {}) {
    const tenant = cartScopeOf(context);
    const code = String(productId || '');
    if (!CODE.test(code)) throw new TypeError('Store cart product ID is invalid.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(`
        SELECT cart.items
        FROM store_customer_carts cart
        JOIN telegram_bots b
          ON b.id = $4 AND b.project_id = cart.project_id
         AND b.client_id = cart.client_id AND b.active = TRUE
        WHERE cart.project_id = $1 AND cart.client_id = $2
          AND cart.telegram_user_id = $3 AND cart.bot_id = $4
        FOR UPDATE OF cart
      `, [tenant.projectId, tenant.clientId, tenant.shopperTelegramUserId, tenant.botId]);
      if (!current.rowCount) {
        await client.query('COMMIT');
        return { items: [], revision: 0, updatedAt: null };
      }
      const items = normalizeCartItems(current.rows[0].items).filter(item => item.productId !== code);
      const updated = await client.query(`
        UPDATE store_customer_carts
        SET items = $4::jsonb, revision = revision + 1, updated_at = NOW()
        WHERE project_id = $1 AND client_id = $2 AND telegram_user_id = $3 AND bot_id = $5
        RETURNING items, revision, updated_at
      `, [tenant.projectId, tenant.clientId, tenant.shopperTelegramUserId, JSON.stringify(items), tenant.botId]);
      await client.query('COMMIT');
      return {
        items: normalizeCartItems(updated.rows[0].items),
        revision: Number(updated.rows[0].revision),
        updatedAt: updated.rows[0].updated_at
      };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }

  async function quoteCart({ context, items, idempotencyKey } = {}) {
    const tenant = tenantOf(context);
    const cleanItems = validateItems(items);
    const key = validateIdempotencyKey(idempotencyKey);
    const hash = requestHash(cleanItems);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query(`
        SELECT q.request_hash, q.quote
        FROM store_checkout_quotes q
        JOIN clients c ON c.id = q.client_id
        WHERE q.project_id = $1 AND q.client_id = $2 AND q.idempotency_key = $3
          AND c.telegram_user_id = $4
        FOR UPDATE OF q
      `, [tenant.projectId, tenant.clientId, key, tenant.telegramUserId]);
      if (existing.rowCount) {
        if (existing.rows[0].request_hash !== hash) throw new Error('Store quote idempotency key was reused with different cart contents.');
        await client.query('COMMIT');
        return existing.rows[0].quote;
      }
      const codes = cleanItems.map(item => item.productId);
      const products = await client.query(`
        SELECT p.product_code, p.title, p.price_minor, p.currency, p.is_active
        FROM store_products p
        JOIN clients c ON c.id = p.client_id
        WHERE p.project_id = $1 AND p.client_id = $2 AND c.telegram_user_id = $4
          AND p.product_code = ANY($3::text[])
        ORDER BY p.product_code
        FOR SHARE OF p
      `, [tenant.projectId, tenant.clientId, codes, tenant.telegramUserId]);
      if (products.rowCount !== cleanItems.length) throw new Error('A requested store product is unavailable.');
      const quote = quoteFromRows(cleanItems, products.rows, clock() + QUOTE_TTL_MS);
      const inserted = await client.query(`
        INSERT INTO store_checkout_quotes
          (project_id, client_id, idempotency_key, request_hash, quote, expires_at)
        VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz)
        ON CONFLICT (project_id, idempotency_key) DO NOTHING
        RETURNING quote
      `, [tenant.projectId, tenant.clientId, key, hash, JSON.stringify(quote), quote.expiresAt]);
      if (inserted.rowCount) {
        await client.query('COMMIT');
        return inserted.rows[0].quote;
      }
      const raced = await client.query(`
        SELECT q.request_hash, q.quote
        FROM store_checkout_quotes q
        JOIN clients c ON c.id = q.client_id
        WHERE q.project_id = $1 AND q.client_id = $2 AND q.idempotency_key = $3
          AND c.telegram_user_id = $4
        FOR UPDATE OF q
      `, [tenant.projectId, tenant.clientId, key, tenant.telegramUserId]);
      if (!raced.rowCount || raced.rows[0].request_hash !== hash) {
        throw new Error('Store quote idempotency key was reused with different cart contents.');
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

  async function getQuoteStatus({ context, idempotencyKey } = {}) {
    const tenant = tenantOf(context);
    const key = validateIdempotencyKey(idempotencyKey);
    const result = await pool.query(`
      SELECT q.quote, q.expires_at
      FROM store_checkout_quotes q
      JOIN clients c ON c.id = q.client_id
      WHERE q.project_id = $1 AND q.client_id = $2
        AND c.telegram_user_id = $4 AND q.idempotency_key = $3
    `, [tenant.projectId, tenant.clientId, key, tenant.telegramUserId]);
    if (!result.rowCount) return { status: 'not_found' };
    const quote = result.rows[0].quote;
    if (Date.parse(result.rows[0].expires_at) <= clock()) return { status: 'failed' };
    return { status: 'quoted', quote };
  }

  async function reserveStock({ context, orderId, items, idempotencyKey } = {}) {
    const tenant = tenantOf(context);
    const order = String(orderId || '');
    const key = validateIdempotencyKey(idempotencyKey);
    const cleanItems = validateItems(items);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const orderResult = await client.query(`
        SELECT r.id, r.idempotency_key, r.payload
        FROM product_engine_records r
        JOIN clients c ON c.id = r.client_id
        WHERE r.id = $1 AND r.project_id = $2 AND r.client_id = $3
          AND c.telegram_user_id = $4
          AND r.product_key = 'store' AND r.record_type = 'store_order'
        FOR UPDATE OF r
      `, [order, tenant.projectId, tenant.clientId, tenant.telegramUserId]);
      if (!orderResult.rowCount || orderResult.rows[0].idempotency_key !== key ||
          requestHash(validateItems(orderResult.rows[0].payload.items)) !== requestHash(cleanItems)) {
        throw new Error('Store order ownership or reservation contents could not be verified.');
      }
      const existing = await client.query(`
        SELECT order_record_id, status, reservation_reference, items
        FROM store_stock_reservations
        WHERE project_id = $1 AND client_id = $2 AND idempotency_key = $3
        FOR UPDATE
      `, [tenant.projectId, tenant.clientId, key]);
      if (existing.rowCount) {
        const prior = existing.rows[0];
        if (String(prior.order_record_id) !== order ||
            requestHash(validateItems(prior.items)) !== requestHash(cleanItems)) {
          throw new Error('Store reservation idempotency key conflicts with a different order or item set.');
        }
        await client.query('COMMIT');
        return prior.status === 'reserved'
          ? { status: 'reserved', reservationReference: prior.reservation_reference }
          : { status: prior.status };
      }
      const products = await client.query(`
        SELECT product_code, available_quantity
        FROM store_products
        WHERE project_id = $1 AND client_id = $2 AND product_code = ANY($3::text[]) AND is_active = TRUE
        ORDER BY product_code
        FOR UPDATE
      `, [tenant.projectId, tenant.clientId, cleanItems.map(item => item.productId)]);
      const byCode = new Map(products.rows.map(row => [row.product_code, Number(row.available_quantity)]));
      const unavailable = products.rowCount !== cleanItems.length ||
        cleanItems.some(item => !byCode.has(item.productId) || byCode.get(item.productId) < item.quantity);
      if (unavailable) {
        await client.query(`
          INSERT INTO store_stock_reservations
            (project_id, client_id, order_record_id, idempotency_key, status, items)
          VALUES ($1, $2, $3, $4, 'out_of_stock', $5::jsonb)
        `, [tenant.projectId, tenant.clientId, order, key, JSON.stringify(cleanItems)]);
        await client.query('COMMIT');
        return { status: 'out_of_stock' };
      }
      for (const item of cleanItems) {
        const changed = await client.query(`
          UPDATE store_products
          SET available_quantity = available_quantity - $4, updated_at = NOW()
          WHERE project_id = $1 AND client_id = $2 AND product_code = $3
            AND available_quantity >= $4 AND is_active = TRUE
        `, [tenant.projectId, tenant.clientId, item.productId, item.quantity]);
        if (changed.rowCount !== 1) throw new Error('Store stock changed while reservation was being committed.');
      }
      const inserted = await client.query(`
        INSERT INTO store_stock_reservations
          (project_id, client_id, order_record_id, idempotency_key, status, reservation_reference, items)
        VALUES ($1, $2, $3, $4, 'reserved', $5, $6::jsonb)
        RETURNING reservation_reference
      `, [tenant.projectId, tenant.clientId, order, key,
        'store-res-' + crypto.randomUUID(), JSON.stringify(cleanItems)]);
      await client.query('COMMIT');
      return { status: 'reserved', reservationReference: inserted.rows[0].reservation_reference };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }

  async function releaseStock({ context, orderId, reservationReference, idempotencyKey } = {}) {
    const tenant = tenantOf(context);
    const order = String(orderId || '');
    if (!/^\d+$/.test(order) || String(idempotencyKey || '') !== 'release_' + order) {
      throw new TypeError('Store stock release identity is invalid.');
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query(`
        SELECT s.id, s.status, s.reservation_reference, s.items
        FROM store_stock_reservations s
        JOIN clients c ON c.id = s.client_id
        WHERE s.project_id = $1 AND s.client_id = $2 AND s.order_record_id = $3
          AND c.telegram_user_id = $4
        FOR UPDATE OF s
      `, [tenant.projectId, tenant.clientId, order, tenant.telegramUserId]);
      if (!found.rowCount) throw new Error('Store stock reservation was not found in this project.');
      const reservation = found.rows[0];
      if (!reservation.reservation_reference ||
          reservation.reservation_reference !== reservationReference) {
        throw new Error('Store stock reservation cannot be released with the supplied reference.');
      }
      if (reservation.status === 'released') {
        await client.query('COMMIT');
        return { status: 'released', reference: 'store-release-' + reservation.id };
      }
      if (reservation.status !== 'reserved') {
        throw new Error('Store stock reservation cannot be released with the supplied reference.');
      }
      const items = validateItems(reservation.items);
      for (const item of items) {
        const changed = await client.query(`
          UPDATE store_products
          SET available_quantity = available_quantity + $4, updated_at = NOW()
          WHERE project_id = $1 AND client_id = $2 AND product_code = $3
        `, [tenant.projectId, tenant.clientId, item.productId, item.quantity]);
        if (changed.rowCount !== 1) throw new Error('Reserved store product no longer exists.');
      }
      const updated = await client.query(`
        UPDATE store_stock_reservations
        SET status = 'released', updated_at = NOW()
        WHERE id = $1 AND project_id = $2 AND client_id = $3 AND status = 'reserved'
        RETURNING id
      `, [reservation.id, tenant.projectId, tenant.clientId]);
      if (updated.rowCount !== 1) throw new Error('Store stock release lost reservation ownership.');
      await client.query('COMMIT');
      return { status: 'released', reference: 'store-release-' + reservation.id };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }

  async function getReservationStatus({ context, orderId, idempotencyKey } = {}) {
    const tenant = tenantOf(context);
    const key = validateIdempotencyKey(idempotencyKey);
    const result = await pool.query(`
      SELECT s.status, s.reservation_reference
      FROM store_stock_reservations s
      JOIN clients c ON c.id = s.client_id
      WHERE s.project_id = $1 AND s.client_id = $2 AND s.order_record_id = $3
        AND s.idempotency_key = $4 AND c.telegram_user_id = $5
    `, [tenant.projectId, tenant.clientId, String(orderId || ''), key, tenant.telegramUserId]);
    if (!result.rowCount) return { status: 'not_found' };
    return result.rows[0].status === 'reserved'
      ? { status: 'reserved', reservationReference: result.rows[0].reservation_reference }
      : { status: result.rows[0].status };
  }

  async function getReleaseStatus({ context, orderId, idempotencyKey } = {}) {
    const tenant = tenantOf(context);
    const order = String(orderId || '');
    if (!/^\d+$/.test(order) || String(idempotencyKey || '') !== 'release_' + order) {
      throw new TypeError('Store stock release identity is invalid.');
    }
    const result = await pool.query(`
      SELECT s.id, s.status, s.reservation_reference
      FROM store_stock_reservations s
      JOIN clients c ON c.id = s.client_id
      WHERE s.project_id = $1 AND s.client_id = $2 AND s.order_record_id = $3
        AND c.telegram_user_id = $4
    `, [tenant.projectId, tenant.clientId, order, tenant.telegramUserId]);
    if (!result.rowCount) return { status: 'not_found' };
    if (result.rows[0].status === 'reserved') {
      return { status: 'reserved', reservationReference: result.rows[0].reservation_reference };
    }
    if (result.rows[0].status === 'released') {
      return { status: 'released', reference: 'store-release-' + result.rows[0].id };
    }
    return { status: 'pending' };
  }

  return Object.freeze({
    createProduct, updateProduct, adjustStock, listProducts, listAdminProducts, getCart, setCartItem, removeCartItem, quoteCart,
    getQuoteStatus, reserveStock, releaseStock, getReservationStatus, getReleaseStatus
  });
}

module.exports = { createStoreCatalog, validateItems, validateIdempotencyKey };
