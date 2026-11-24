'use strict';

const crypto = require('node:crypto');

const CODE = /^[A-Za-z0-9_-]{1,100}$/;
const SLOT_CODE = /^[A-Za-z0-9._:-]{1,160}$/;
const IDEMPOTENCY = /^[A-Za-z0-9_-]{8,120}$/;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const HOLD_TTL_MS = 5 * 60 * 1000;

function tenantOf(context) {
  const projectId = String(context?.project?.id || '');
  const clientId = String(context?.tenant?.clientId || '');
  const telegramUserId = String(context?.tenant?.telegramUserId || '');
  if (!/^\d+$/.test(projectId) || !/^\d+$/.test(clientId) || !/^\d+$/.test(telegramUserId)) {
    throw new TypeError('Verified booking project and tenant context is required.');
  }
  return { projectId, clientId, telegramUserId };
}

function boundedText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new TypeError(label + ' is invalid.');
  }
  return value.trim();
}

function createBookingCatalog({ pool, authorizeOwner = null, clock = () => Date.now() } = {}) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool with query/connect is required for booking catalog.');
  }
  if (typeof clock !== 'function') throw new TypeError('A booking catalog clock is required.');

  async function assertOwner(context) {
    const tenant = tenantOf(context);
    const actorTelegramUserId = String(context?.actor?.telegramUserId || '');
    if (!/^\d+$/.test(actorTelegramUserId) || typeof authorizeOwner !== 'function' ||
        await authorizeOwner({ context, actorTelegramUserId, projectId: tenant.projectId }) !== true) {
      throw new Error('Booking schedule administration requires verified owner authorization.');
    }
    const result = await pool.query(`
      SELECT p.id
      FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      WHERE p.id = $1 AND p.client_id = $2 AND c.telegram_user_id = $3
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, tenant.telegramUserId]);
    if (result.rowCount !== 1) throw new Error('Booking project ownership could not be verified.');
    return tenant;
  }

  async function createService({ context, serviceId, title, durationMinutes, amountMinor, currency } = {}) {
    const tenant = await assertOwner(context);
    const code = boundedText(String(serviceId || ''), 'Booking service ID', 100);
    if (!CODE.test(code)) throw new TypeError('Booking service ID is invalid.');
    const duration = Number(durationMinutes);
    const amount = Number(amountMinor);
    if (!Number.isInteger(duration) || duration < 5 || duration > 1440 ||
        !Number.isSafeInteger(amount) || amount < 0 || amount > MAX_SAFE ||
        !/^[A-Z]{3}$/.test(String(currency || ''))) {
      throw new TypeError('Booking service duration, amount, or currency is invalid.');
    }
    const result = await pool.query(`
      INSERT INTO booking_services (
        project_id, client_id, service_code, title, duration_minutes, price_minor, currency
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (project_id, service_code) DO UPDATE
        SET title = EXCLUDED.title, duration_minutes = EXCLUDED.duration_minutes,
            price_minor = EXCLUDED.price_minor, currency = EXCLUDED.currency,
            is_active = TRUE, updated_at = NOW()
      RETURNING service_code AS "serviceId", title, duration_minutes AS "durationMinutes",
        price_minor AS "amountMinor", currency, is_active AS "isActive"
    `, [tenant.projectId, tenant.clientId, code,
      boundedText(String(title || ''), 'Booking service title', 160), duration, amount, currency]);
    return result.rows[0];
  }

  async function createSlot({ context, serviceId, slotId, startsAt, endsAt, amountMinor = null } = {}) {
    const tenant = await assertOwner(context);
    const serviceCode = boundedText(String(serviceId || ''), 'Booking service ID', 100);
    const slotCode = boundedText(String(slotId || ''), 'Booking slot ID', 160);
    if (!CODE.test(serviceCode) || !SLOT_CODE.test(slotCode)) throw new TypeError('Booking service or slot ID is invalid.');
    const start = Date.parse(startsAt);
    const end = Date.parse(endsAt);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || start <= clock()) {
      throw new TypeError('Booking slot must have a valid future time window.');
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const service = await client.query(`
        SELECT id, price_minor, currency, is_active
        FROM booking_services
        WHERE project_id = $1 AND client_id = $2 AND service_code = $3
        FOR UPDATE
      `, [tenant.projectId, tenant.clientId, serviceCode]);
      if (service.rowCount !== 1 || service.rows[0].is_active !== true) {
        throw new Error('Booking service is not active in this project.');
      }
      const amount = amountMinor == null ? Number(service.rows[0].price_minor) : Number(amountMinor);
      if (!Number.isSafeInteger(amount) || amount < 0 || amount > MAX_SAFE) {
        throw new TypeError('Booking slot amount is invalid.');
      }
      const existingSlot = await client.query(`
        SELECT id FROM booking_slots
        WHERE project_id = $1 AND client_id = $2 AND slot_code = $3
        FOR UPDATE
      `, [tenant.projectId, tenant.clientId, slotCode]);
      if (existingSlot.rowCount === 1) {
        await client.query(`
          UPDATE booking_reservations SET status = 'expired', updated_at = NOW()
          WHERE slot_id = $1 AND project_id = $2 AND client_id = $3
            AND status = 'held' AND hold_expires_at <= $4
        `, [existingSlot.rows[0].id, tenant.projectId, tenant.clientId, new Date(clock()).toISOString()]);
        const activeReservation = await client.query(`
          SELECT id FROM booking_reservations
          WHERE slot_id = $1 AND project_id = $2 AND client_id = $3
            AND status IN ('held','confirmed')
          LIMIT 1
          FOR UPDATE
        `, [existingSlot.rows[0].id, tenant.projectId, tenant.clientId]);
        if (activeReservation.rowCount > 0) {
          throw new Error('A booking slot with an active reservation cannot be edited.');
        }
      }
      const result = await client.query(`
        INSERT INTO booking_slots (
          project_id, client_id, service_id, slot_code, starts_at, ends_at, amount_minor, currency
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (project_id, slot_code) DO UPDATE
          SET service_id = EXCLUDED.service_id, starts_at = EXCLUDED.starts_at,
              ends_at = EXCLUDED.ends_at, amount_minor = EXCLUDED.amount_minor,
              currency = EXCLUDED.currency, is_active = TRUE, updated_at = NOW()
        RETURNING slot_code AS "slotId", starts_at AS "startsAt", ends_at AS "endsAt",
          amount_minor AS "amountMinor", currency
      `, [tenant.projectId, tenant.clientId, service.rows[0].id, slotCode,
        new Date(start).toISOString(), new Date(end).toISOString(), amount, service.rows[0].currency]);
      await client.query('COMMIT');
      return result.rows[0];
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function searchAvailability({ context, serviceId, from, to }) {
    const tenant = tenantOf(context);
    const code = boundedText(String(serviceId || ''), 'Booking service ID', 100);
    const fromTime = Date.parse(from);
    const toTime = Date.parse(to);
    if (!CODE.test(code) || !Number.isFinite(fromTime) || !Number.isFinite(toTime) ||
        toTime <= fromTime || toTime - fromTime > 93 * 86400000) {
      throw new TypeError('Booking availability search range is invalid.');
    }
    const result = await pool.query(`
      SELECT s.slot_code AS "slotId", s.starts_at AS "startsAt", s.ends_at AS "endsAt",
        s.amount_minor AS "amountMinor", s.currency
      FROM booking_slots s
      JOIN booking_services v
        ON v.id = s.service_id AND v.project_id = s.project_id AND v.client_id = s.client_id
      WHERE s.project_id = $1 AND s.client_id = $2 AND v.service_code = $3
        AND v.is_active = TRUE AND s.is_active = TRUE
        AND s.starts_at >= $4 AND s.starts_at < $5
        AND NOT EXISTS (
          SELECT 1 FROM booking_reservations r
          WHERE r.slot_id = s.id AND r.project_id = s.project_id AND r.client_id = s.client_id
            AND (r.status = 'confirmed' OR
              (r.status = 'held' AND r.hold_expires_at > $6))
        )
      ORDER BY s.starts_at ASC, s.slot_code ASC
      LIMIT 100
    `, [tenant.projectId, tenant.clientId, code,
      new Date(fromTime).toISOString(), new Date(toTime).toISOString(), new Date(clock()).toISOString()]);
    return result.rows.map(row => ({
      ...row,
      startsAt: new Date(row.startsAt).toISOString(),
      endsAt: new Date(row.endsAt).toISOString(),
      amountMinor: Number(row.amountMinor)
    }));
  }

  async function reserveSlot({ context, serviceId, slotId, idempotencyKey }) {
    const tenant = tenantOf(context);
    const serviceCode = boundedText(String(serviceId || ''), 'Booking service ID', 100);
    const slotCode = boundedText(String(slotId || ''), 'Booking slot ID', 160);
    const key = boundedText(String(idempotencyKey || ''), 'Booking idempotency key', 120);
    if (!CODE.test(serviceCode) || !SLOT_CODE.test(slotCode) || !IDEMPOTENCY.test(key)) {
      throw new TypeError('Booking reservation identifiers are invalid.');
    }
    const requestHash = crypto.createHash('sha256')
      .update(JSON.stringify({ serviceId: serviceCode, slotId: slotCode })).digest('hex');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const prior = await client.query(`
        SELECT id, request_hash, hold_reference, booking_reference, status, hold_expires_at
        FROM booking_reservations
        WHERE project_id = $1 AND client_id = $2 AND idempotency_key = $3
        FOR UPDATE
      `, [tenant.projectId, tenant.clientId, key]);
      if (prior.rowCount === 1) {
        const row = prior.rows[0];
        if (row.request_hash !== requestHash) throw new Error('Booking idempotency key was reused for a different slot.');
        if (row.status === 'held' && Date.parse(row.hold_expires_at) <= clock()) {
          await client.query(`
            UPDATE booking_reservations SET status = 'expired', updated_at = NOW()
            WHERE id = $1 AND project_id = $2 AND client_id = $3 AND status = 'held'
          `, [row.id, tenant.projectId, tenant.clientId]);
          await client.query('COMMIT');
          return { status: 'unavailable' };
        }
        await client.query('COMMIT');
        return row.status === 'held' || row.status === 'confirmed'
          ? { status: 'held', holdReference: row.hold_reference, expiresAt: new Date(row.hold_expires_at).toISOString() }
          : { status: 'unavailable' };
      }

      const slot = await client.query(`
        SELECT s.id, v.service_code
        FROM booking_slots s
        JOIN booking_services v
          ON v.id = s.service_id AND v.project_id = s.project_id AND v.client_id = s.client_id
        WHERE s.project_id = $1 AND s.client_id = $2 AND s.slot_code = $3
          AND v.service_code = $4 AND v.is_active = TRUE AND s.is_active = TRUE
          AND s.starts_at > $5
        FOR UPDATE OF s
      `, [tenant.projectId, tenant.clientId, slotCode, serviceCode, new Date(clock()).toISOString()]);
      if (slot.rowCount !== 1) {
        await client.query('COMMIT');
        return { status: 'unavailable' };
      }
      await client.query(`
        UPDATE booking_reservations
        SET status = 'expired', updated_at = NOW()
        WHERE slot_id = $1 AND project_id = $2 AND client_id = $3
          AND status = 'held' AND hold_expires_at <= $4
      `, [slot.rows[0].id, tenant.projectId, tenant.clientId, new Date(clock()).toISOString()]);
      const active = await client.query(`
        SELECT id FROM booking_reservations
        WHERE slot_id = $1 AND project_id = $2 AND client_id = $3
          AND status IN ('held','confirmed')
        LIMIT 1
        FOR UPDATE
      `, [slot.rows[0].id, tenant.projectId, tenant.clientId]);
      if (active.rowCount > 0) {
        await client.query('COMMIT');
        return { status: 'unavailable' };
      }
      const holdReference = 'hold_' + crypto.randomBytes(24).toString('hex');
      const expiresAt = new Date(clock() + HOLD_TTL_MS);
      await client.query(`
        INSERT INTO booking_reservations (
          project_id, client_id, slot_id, idempotency_key, request_hash,
          hold_reference, status, hold_expires_at
        ) VALUES ($1, $2, $3, $4, $5, $6, 'held', $7)
      `, [tenant.projectId, tenant.clientId, slot.rows[0].id, key, requestHash,
        holdReference, expiresAt.toISOString()]);
      await client.query('COMMIT');
      return { status: 'held', holdReference, expiresAt: expiresAt.toISOString() };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function findReservation(context, { holdReference, bookingReference, idempotencyKey } = {}) {
    const tenant = tenantOf(context);
    const result = await pool.query(`
      SELECT id, status, hold_reference, booking_reference, hold_expires_at
      FROM booking_reservations
      WHERE project_id = $1 AND client_id = $2
        AND (($3::text IS NOT NULL AND hold_reference = $3)
          OR ($4::text IS NOT NULL AND booking_reference = $4)
          OR ($5::text IS NOT NULL AND idempotency_key = $5))
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, holdReference || null,
      bookingReference || null, idempotencyKey || null]);
    if (result.rowCount !== 1) return null;
    const row = result.rows[0];
    if (row.status === 'held' && Date.parse(row.hold_expires_at) <= clock()) {
      await pool.query(`
        UPDATE booking_reservations SET status = 'expired', updated_at = NOW()
        WHERE id = $1 AND project_id = $2 AND client_id = $3 AND status = 'held'
      `, [row.id, tenant.projectId, tenant.clientId]);
      return { ...row, status: 'expired' };
    }
    return row;
  }

  async function confirmHold({ context, holdReference }) {
    const tenant = tenantOf(context);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(`
        SELECT r.id, r.status, r.hold_expires_at, r.booking_reference,
          s.starts_at
        FROM booking_reservations r
        JOIN booking_slots s
          ON s.id = r.slot_id AND s.project_id = r.project_id AND s.client_id = r.client_id
        WHERE r.project_id = $1 AND r.client_id = $2 AND r.hold_reference = $3
        FOR UPDATE OF r, s
      `, [tenant.projectId, tenant.clientId, String(holdReference || '')]);
      if (result.rowCount !== 1) {
        await client.query('COMMIT');
        return { status: 'rejected' };
      }
      const row = result.rows[0];
      if (row.status === 'confirmed') {
        await client.query('COMMIT');
        return { status: 'confirmed', bookingReference: row.booking_reference };
      }
      if (row.status !== 'held' || Date.parse(row.hold_expires_at) <= clock() ||
          Date.parse(row.starts_at) <= clock()) {
        if (row.status === 'held') {
          await client.query(`UPDATE booking_reservations SET status = 'expired', updated_at = NOW() WHERE id = $1 AND project_id = $2 AND client_id = $3 AND status = 'held'`, [row.id, tenant.projectId, tenant.clientId]);
        }
        await client.query('COMMIT');
        return { status: 'rejected' };
      }
      const bookingReference = 'booking_' + crypto.randomBytes(18).toString('hex');
      await client.query(`
        UPDATE booking_reservations
        SET status = 'confirmed', booking_reference = $1, updated_at = NOW()
        WHERE id = $2 AND project_id = $3 AND client_id = $4 AND status = 'held'
      `, [bookingReference, row.id, tenant.projectId, tenant.clientId]);
      await client.query('COMMIT');
      return { status: 'confirmed', bookingReference };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function getReservationStatus({ context, holdReference = null, bookingReference = null, idempotencyKey = null }) {
    const row = await findReservation(context, { holdReference, bookingReference, idempotencyKey });
    if (!row) return { status: 'not_found' };
    return {
      status: row.status,
      bookingReference: row.booking_reference || null,
      holdReference: row.hold_reference
    };
  }

  async function cancelReservation({ context, holdReference = null, bookingReference = null }) {
    const tenant = tenantOf(context);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(`
        SELECT id, status, hold_expires_at
        FROM booking_reservations
        WHERE project_id = $1 AND client_id = $2
          AND (($3::text IS NOT NULL AND hold_reference = $3)
            OR ($4::text IS NOT NULL AND booking_reference = $4))
        LIMIT 1
        FOR UPDATE
      `, [tenant.projectId, tenant.clientId, holdReference || null, bookingReference || null]);
      if (result.rowCount !== 1) {
        await client.query('COMMIT');
        return { status: 'rejected' };
      }
      const row = result.rows[0];
      if (row.status === 'held' && Date.parse(row.hold_expires_at) <= clock()) {
        await client.query(`UPDATE booking_reservations SET status = 'expired', updated_at = NOW() WHERE id = $1 AND project_id = $2 AND client_id = $3`, [row.id, tenant.projectId, tenant.clientId]);
        await client.query('COMMIT');
        return { status: 'rejected' };
      }
      if (!['held','confirmed'].includes(row.status)) {
        await client.query('COMMIT');
        return { status: 'rejected' };
      }
      await client.query(`
        UPDATE booking_reservations SET status = 'cancelled', updated_at = NOW()
        WHERE id = $1 AND project_id = $2 AND client_id = $3
      `, [row.id, tenant.projectId, tenant.clientId]);
      await client.query('COMMIT');
      return { status: 'cancelled' };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  return Object.freeze({
    createService,
    createSlot,
    searchAvailability,
    reserveSlot,
    confirmHold,
    getReservationStatus,
    cancelReservation
  });
}

module.exports = { HOLD_TTL_MS, createBookingCatalog };
