'use strict';

const PRODUCT_KEY = 'booking';
const RECORD_TYPE = 'booking_reservation';
const KEY = /^[A-Za-z0-9_-]{8,120}$/;
const SLOT = /^[A-Za-z0-9._:-]{1,160}$/;

function requireAdapter(adapter, methods) {
  if (!adapter || methods.some(name => typeof adapter[name] !== 'function')) {
    throw new Error('An approved booking availability and reservation adapter is not configured.');
  }
  return adapter;
}
function boundedText(value, label, max = 160) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new TypeError(label + ' is invalid.');
  }
  return value.trim();
}
function validateSlot(slot) {
  if (!slot || typeof slot !== 'object' || Array.isArray(slot) ||
      !SLOT.test(String(slot.slotId || '')) ||
      typeof slot.startsAt !== 'string' || !Number.isFinite(Date.parse(slot.startsAt)) ||
      typeof slot.endsAt !== 'string' || !Number.isFinite(Date.parse(slot.endsAt)) ||
      Date.parse(slot.endsAt) <= Date.parse(slot.startsAt) ||
      !/^[A-Z]{3}$/.test(String(slot.currency || '')) ||
      !Number.isSafeInteger(slot.amountMinor) || slot.amountMinor < 0) {
    throw new Error('Booking provider returned an invalid availability slot.');
  }
  return { slotId: slot.slotId, startsAt: new Date(slot.startsAt).toISOString(),
    endsAt: new Date(slot.endsAt).toISOString(), currency: slot.currency, amountMinor: slot.amountMinor };
}
function createBookingWorkflow({ records, booking = null, clock = () => Date.now() }) {
  if (typeof clock !== 'function') throw new TypeError('A booking workflow clock is required.');
  if (!records || ['create','findByIdempotencyKey','get','transition'].some(k => typeof records[k] !== 'function')) {
    throw new TypeError('The shared product-engine records repository is required.');
  }
  async function getReservation(context, id) {
    if (!/^\d+$/.test(String(id || ''))) throw new TypeError('A valid reservation ID is required.');
    const record = await records.get({ context, productKey: PRODUCT_KEY, recordId: String(id) });
    if (!record || record.record_type !== RECORD_TYPE) throw new Error('Reservation was not found in this project.');
    return record;
  }
  function move(context, record, fromStatuses, toStatus, result) {
    return records.transition({ context, productKey: PRODUCT_KEY, recordId: String(record.id), fromStatuses, toStatus, result });
  }
  async function handle({ action, payload = {}, context }) {
    if (!context || !context.tenant || !context.project) throw new TypeError('Verified project and tenant context is required.');
    if (action === 'search_availability') {
      const adapter = requireAdapter(booking, ['searchAvailability']);
      const serviceId = boundedText(String(payload.serviceId || ''), 'Service ID', 100);
      const from = boundedText(String(payload.from || ''), 'Search start');
      const to = boundedText(String(payload.to || ''), 'Search end');
      if (!Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to)) ||
          Date.parse(to) <= Date.parse(from) || Date.parse(to) - Date.parse(from) > 93 * 86400000) {
        throw new TypeError('Availability search range must be valid and no longer than 93 days.');
      }
      const rows = await adapter.searchAvailability({ context, serviceId, from: new Date(from).toISOString(), to: new Date(to).toISOString() });
      if (!Array.isArray(rows)) throw new Error('Booking provider returned an invalid availability list.');
      return rows.slice(0, 100).map(validateSlot);
    }
    if (action === 'request_reservation') {
      const serviceId = boundedText(String(payload.serviceId || ''), 'Service ID', 100);
      const slotId = boundedText(String(payload.slotId || ''), 'Slot ID', 160);
      if (!SLOT.test(slotId)) throw new TypeError('Slot ID is invalid.');
      const customerNote = payload.customerNote == null ? '' : String(payload.customerNote);
      if (customerNote.length > 500) throw new TypeError('Customer note is too long.');
      const idempotencyKey = boundedText(String(payload.idempotencyKey || ''), 'Idempotency key', 120);
      if (!KEY.test(idempotencyKey)) throw new TypeError('Idempotency key is invalid.');
      const requestPayload = { serviceId, slotId, customerNote };
      const existing = await records.findByIdempotencyKey({ context, productKey: PRODUCT_KEY,
        recordType: RECORD_TYPE, idempotencyKey, payload: requestPayload });
      if (existing) return { created: false, reservation: existing,
        pending: ['reserving','reservation_reconciliation_required'].includes(existing.status) };
      const adapter = requireAdapter(booking, ['reserveSlot']);
      const reservation = await records.create({ context, productKey: PRODUCT_KEY,
        recordType: RECORD_TYPE, status: 'reserving', idempotencyKey, payload: requestPayload, result: {} });
      if (!reservation.created) return { created: false, reservation: reservation.record, pending: true };
      try {
        // The provider must atomically reserve the slot and deduplicate this key.
        const response = await adapter.reserveSlot({ context, serviceId, slotId, customerNote, idempotencyKey });
        if (!response || !['held','unavailable','pending'].includes(response.status)) {
          throw new Error('Booking provider returned an invalid reservation status.');
        }
        const holdReference = response.holdReference == null ? null :
          boundedText(String(response.holdReference), 'Hold reference');
        const expiresAt = response.expiresAt == null ? null : String(response.expiresAt);
        if (response.status === 'held' && (!holdReference || !expiresAt ||
            !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= clock())) {
          throw new Error('Booking provider returned an invalid or expired hold.');
        }
        const status = response.status === 'held' ? 'held' :
          response.status === 'unavailable' ? 'slot_unavailable' : 'reservation_reconciliation_required';
        return { created: true, reservation: await move(context, reservation.record, ['reserving'], status,
          { holdReference, expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null }) };
      } catch (error) {
        try { await move(context, reservation.record, ['reserving'], 'reservation_reconciliation_required',
          { reservationReconciliationRequired: true }); } catch (_) {}
        throw error;
      }
    }
    if (action === 'confirm_reservation') {
      if (payload.confirmed !== true) throw new Error('Explicit customer confirmation is required before confirming a reservation.');
      const adapter = requireAdapter(booking, ['confirmHold']);
      const record = await getReservation(context, payload.reservationId);
      if (record.status !== 'held') throw new Error('Only an active held reservation can be confirmed.');
      if (!record.result?.holdReference || !Number.isFinite(Date.parse(record.result.expiresAt)) ||
          Date.parse(record.result.expiresAt) <= clock()) throw new Error('Reservation hold has expired.');
      await move(context, record, ['held'], 'confirming', record.result);
      try {
        const response = await adapter.confirmHold({ context, holdReference: record.result.holdReference,
          idempotencyKey: 'confirm_' + record.id });
        if (!response || !['confirmed','rejected','pending'].includes(response.status)) throw new Error('Booking provider returned an invalid confirmation status.');
        return await move(context, record, ['confirming'],
          response.status === 'pending' ? 'confirmation_reconciliation_required' :
            response.status, { ...record.result, bookingReference: response.bookingReference == null ? null :
              boundedText(String(response.bookingReference), 'Booking reference') });
      } catch (error) {
        try { await move(context, record, ['confirming'], 'confirmation_reconciliation_required',
          { ...record.result, confirmationReconciliationRequired: true }); } catch (_) {}
        throw error;
      }
    }
    if (action === 'reconcile_reservation') {
      const record = await getReservation(context, payload.reservationId);
      if (!['reserving','reservation_reconciliation_required','confirming','confirmation_reconciliation_required',
        'cancelling','cancellation_reconciliation_required'].includes(record.status)) return record;
      const adapter = requireAdapter(booking, ['getReservationStatus']);
      const response = await adapter.getReservationStatus({ context, holdReference: record.result?.holdReference || null,
        bookingReference: record.result?.bookingReference || null, idempotencyKey: record.idempotency_key });
      const allowed = ['held','confirmed','cancelled','expired','slot_unavailable','not_found','pending'];
      if (!response || !allowed.includes(response.status)) throw new Error('Booking provider returned an invalid reservation status.');
      if (['not_found','pending'].includes(response.status)) return record;
      return move(context, record, [record.status], response.status, { ...record.result, reconciled: true });
    }
    if (action === 'cancel_reservation') {
      if (payload.confirmed !== true) throw new Error('Explicit customer confirmation is required before cancelling a reservation.');
      const adapter = requireAdapter(booking, ['cancelReservation']);
      const record = await getReservation(context, payload.reservationId);
      if (!['held','confirmed'].includes(record.status)) throw new Error('Only held or confirmed reservations can be cancelled.');
      await move(context, record, [record.status], 'cancelling', record.result);
      try {
        const response = await adapter.cancelReservation({ context,
          holdReference: record.result?.holdReference || null,
          bookingReference: record.result?.bookingReference || null,
          idempotencyKey: 'cancel_' + record.id });
        if (!response || !['cancelled','rejected','pending'].includes(response.status)) throw new Error('Booking provider returned an invalid cancellation status.');
        return await move(context, record, ['cancelling'],
          response.status === 'pending' ? 'cancellation_reconciliation_required' :
            response.status === 'cancelled' ? 'cancelled' : 'cancellation_rejected', record.result);
      } catch (error) {
        try { await move(context, record, ['cancelling'], 'cancellation_reconciliation_required',
          { ...record.result, cancellationReconciliationRequired: true }); } catch (_) {}
        throw error;
      }
    }
    throw new Error('Unsupported booking action.');
  }
  return Object.freeze({ handle });
}
module.exports = { createBookingWorkflow, validateBookingSlot: validateSlot };
