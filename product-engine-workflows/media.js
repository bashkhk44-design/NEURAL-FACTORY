'use strict';

const PRODUCT_KEY = 'media';
const RECORD_TYPE = 'media_access';
const PROVIDER_REQUEST_TYPE = 'media_provider_request';
const KEY = /^[A-Za-z0-9_-]{8,120}$/;

function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new TypeError(label + ' is invalid.');
  }
  return value.trim();
}
function requireAdapter(adapter, methods) {
  if (!adapter || methods.some(method => typeof adapter[method] !== 'function')) {
    throw new Error('An approved, rights-verified media source adapter is not configured.');
  }
  return adapter;
}
function validHttpsUrl(value, label) {
  let url;
  try { url = new URL(value); } catch (_) { throw new Error(label + ' must be a valid HTTPS URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error(label + ' must be a valid HTTPS URL.');
  return url.toString();
}
function rightsValid(source, now, territory) {
  if (!source || source.status !== 'approved' ||
      !['owned','licensed','customer_authorized'].includes(source.rightsBasis) ||
      typeof source.rightsReference !== 'string' || !source.rightsReference.trim() ||
      !Array.isArray(source.allowedTerritories) || source.allowedTerritories.length === 0 ||
      !source.allowedTerritories.includes(territory) ||
      (source.validFrom && (!Number.isFinite(Date.parse(source.validFrom)) || Date.parse(source.validFrom) > now)) ||
      (source.validUntil && (!Number.isFinite(Date.parse(source.validUntil)) || Date.parse(source.validUntil) <= now))) return false;
  return true;
}
function futureExpiry(value, now) {
  if (typeof value !== 'string' || !value.trim()) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > now;
}
function publicItem(item) {
  return { itemId: text(String(item.itemId || ''), 'Media item ID', 160),
    title: text(String(item.title || ''), 'Media title', 240),
    kind: ['movie','series','episode','music','other'].includes(item.kind) ? item.kind : 'other',
    summary: typeof item.summary === 'string' ? item.summary.slice(0, 1000) : '',
    sourceId: text(String(item.sourceId || ''), 'Media source ID', 160),
    accessType: item.accessType === 'paid' ? 'paid' : 'free' };
}
function createMediaWorkflow({ records, media = null, providerDirectory = null, clock = () => Date.now() }) {
  if (!records || ['create','findByIdempotencyKey','transition'].some(k => typeof records[k] !== 'function')) {
    throw new TypeError('The shared product-engine records repository is required.');
  }
  async function verifyRights(adapter, context, itemId, sourceId, territory) {
    const resolved = await adapter.resolveAuthorizedAsset({ context, itemId, sourceId, territory });
    if (!resolved || !rightsValid(resolved.source, clock(), territory) ||
        resolved.itemId !== itemId || resolved.source.sourceId !== sourceId) {
      throw new Error('Media source rights or item identity could not be verified.');
    }
    return resolved;
  }
  async function replayIfStillAuthorized(record, adapter, context, itemId, sourceId, territory) {
    if (record.status !== 'authorized' || record.result?.accessType === 'paid' || !futureExpiry(record.result?.expiresAt, clock())) {
      throw new Error('Existing media access is not active; request a new access authorization.');
    }
    const resolved = await verifyRights(adapter, context, itemId, sourceId, territory);
    const currentUrl = validHttpsUrl(String(resolved.accessUrl || ''), 'Authorized media access URL');
    const currentExpiry = Date.parse(resolved.expiresAt);
    const recordedExpiry = Date.parse(record.result?.expiresAt);
    const currentAccessType = resolved.accessType === 'paid' ? 'paid' : 'free';
    const currentRightsReference = text(String(resolved.source.rightsReference || ''), 'Rights reference', 300);
    if (!futureExpiry(resolved.expiresAt, clock()) ||
        currentUrl !== record.result?.accessUrl ||
        !Number.isFinite(recordedExpiry) || currentExpiry !== recordedExpiry ||
        currentAccessType !== record.result?.accessType ||
        currentRightsReference !== record.result?.sourceRightsReference) {
      throw new Error('Existing media access no longer matches the current authorized asset; request a new access authorization.');
    }
    return { created: false, access: record };
  }
  async function handle({ action, payload = {}, context }) {
    if (!context?.tenant || !context?.project) throw new TypeError('Verified project and tenant context is required.');
    if (action === 'search_catalog') {
      const adapter = requireAdapter(media, ['searchCatalog']);
      const query = text(String(payload.query || ''), 'Media search query', 120);
      const territory = text(String(payload.territory || ''), 'Territory', 2).toUpperCase();
      if (!/^[A-Z]{2}$/.test(territory)) throw new TypeError('Territory must be an ISO alpha-2 code.');
      const rows = await adapter.searchCatalog({ context, query, territory, limit: 50 });
      if (!Array.isArray(rows)) throw new Error('Media source returned an invalid catalog response.');
      const now = clock();
      return rows.slice(0, 50).filter(row => rightsValid(row.source, now, territory))
        .map(row => ({ ...publicItem(row), sourceName: text(String(row.source.name || ''), 'Media source name', 160) }));
    }
    if (action === 'view_details') {
      const adapter = requireAdapter(media, ['getCatalogItem']);
      const itemId = text(String(payload.itemId || ''), 'Media item ID', 160);
      const territory = text(String(payload.territory || ''), 'Territory', 2).toUpperCase();
      if (!/^[A-Z]{2}$/.test(territory)) throw new TypeError('Territory must be an ISO alpha-2 code.');
      const item = await adapter.getCatalogItem({ context, itemId, territory });
      if (!item || item.itemId !== itemId || !rightsValid(item.source, clock(), territory)) {
        throw new Error('Media item is unavailable under current approved territorial rights.');
      }
      return {
        ...publicItem({ ...item, sourceId: item.source?.sourceId || item.sourceId }),
        sourceName: text(String(item.source?.name || item.sourceName || ''), 'Media source name', 160)
      };
    }
    if (action === 'request_access') {
      if (payload.confirmed !== true) throw new Error('Explicit customer confirmation is required before requesting media access.');
      const adapter = requireAdapter(media, ['resolveAuthorizedAsset']);
      const itemId = text(String(payload.itemId || ''), 'Media item ID', 160);
      const sourceId = text(String(payload.sourceId || ''), 'Media source ID', 160);
      const territory = text(String(payload.territory || ''), 'Territory', 2).toUpperCase();
      if (!/^[A-Z]{2}$/.test(territory)) throw new TypeError('Territory must be an ISO alpha-2 code.');
      const idempotencyKey = text(String(payload.idempotencyKey || ''), 'Idempotency key', 120);
      if (!KEY.test(idempotencyKey)) throw new TypeError('Idempotency key is invalid.');
      const requestPayload = { itemId, sourceId, territory };
      const existing = await records.findByIdempotencyKey({ context, productKey: PRODUCT_KEY,
        recordType: RECORD_TYPE, idempotencyKey, payload: requestPayload });
      if (existing) return replayIfStillAuthorized(existing, adapter, context, itemId, sourceId, territory);
      const created = await records.create({ context, productKey: PRODUCT_KEY, recordType: RECORD_TYPE,
        status: 'resolving', idempotencyKey, payload: requestPayload, result: {} });
      if (!created.created) return replayIfStillAuthorized(created.record, adapter, context, itemId, sourceId, territory);
      try {
        const resolved = await verifyRights(adapter, context, itemId, sourceId, territory);
        if (resolved.accessType === 'paid') {
          throw new Error('Paid media access requires verified payment and is not enabled yet.');
        }
        if (!futureExpiry(resolved.expiresAt, clock())) {
          throw new Error('Media access expiry must be a valid future timestamp.');
        }
        const accessUrl = validHttpsUrl(String(resolved.accessUrl || ''), 'Authorized media access URL');
        const result = { accessUrl, expiresAt: resolved.expiresAt,
          sourceRightsReference: text(String(resolved.source.rightsReference || ''), 'Rights reference', 300),
          accessType: resolved.accessType === 'paid' ? 'paid' : 'free' };
        return { created: true, access: await records.transition({ context, productKey: PRODUCT_KEY,
          recordId: String(created.record.id), fromStatuses: ['resolving'], toStatus: 'authorized', result }) };
      } catch (error) {
        try { await records.transition({ context, productKey: PRODUCT_KEY, recordId: String(created.record.id),
          fromStatuses: ['resolving'], toStatus: 'authorization_failed', result: { reason: 'source_unverified' } }); } catch (_) {}
        throw error;
      }
    }

    if (action === 'request_provider_options') {
      if (!providerDirectory || typeof providerDirectory.discoverOptions !== 'function') {
        throw new Error('Provider discovery is not configured; no external provider has been selected or connected.');
      }
      const capability = text(String(payload.capability || ''), 'Requested media capability', 120);
      const territory = text(String(payload.territory || ''), 'Territory', 2).toUpperCase();
      if (!/^[A-Z]{2}$/.test(territory)) throw new TypeError('Territory must be an ISO alpha-2 code.');
      const requirements = typeof payload.requirements === 'string' ? payload.requirements.trim().slice(0, 500) : '';
      const requesterTelegramUserId = String(context?.actor?.telegramUserId || '');
      if (!/^\\d+$/.test(requesterTelegramUserId)) throw new TypeError('Verified requesting customer identity is required.');
      const idempotencyKey = text(String(payload.idempotencyKey || ''), 'Idempotency key', 120);
      if (!KEY.test(idempotencyKey)) throw new TypeError('Idempotency key is invalid.');
      const requestPayload = { capability, territory, requirements, requesterTelegramUserId };
      const existing = await records.findByIdempotencyKey({
        context, productKey: PRODUCT_KEY, recordType: PROVIDER_REQUEST_TYPE,
        idempotencyKey, payload: requestPayload
      });
      let reservation;
      if (existing) {
        if (existing.status !== 'discovery_failed') return { created: false, request: existing };
        const retried = await records.transition({
          context, productKey: PRODUCT_KEY, recordId: String(existing.id),
          fromStatuses: ['discovery_failed'], toStatus: 'discovering',
          result: { retryRequestedAt: new Date(clock()).toISOString() }
        });
        reservation = { created: true, record: retried };
      } else {
        reservation = await records.create({
          context, productKey: PRODUCT_KEY, recordType: PROVIDER_REQUEST_TYPE,
          status: 'discovering', idempotencyKey, payload: requestPayload, result: {}
        });
        if (!reservation.created) return { created: false, request: reservation.record };
      }
      try {
        const rawOptions = await providerDirectory.discoverOptions({
          context, capability, territory, requirements, idempotencyKey
        });
        if (!Array.isArray(rawOptions) || rawOptions.length < 1 || rawOptions.length > 10) {
          throw new Error('Provider directory returned no valid options.');
        }
        const options = rawOptions.map(option => {
          if (!option || typeof option !== 'object' || Array.isArray(option) ||
              !/^[A-Za-z0-9_-]{1,80}$/.test(String(option.optionId || '')) ||
              !/^[A-Za-z0-9_-]{1,80}$/.test(String(option.providerId || '')) ||
              !Number.isSafeInteger(option.amountMinor) || option.amountMinor < 0 ||
              !/^[A-Z]{3}$/.test(String(option.currency || '')) ||
              !futureExpiry(option.expiresAt, clock())) {
            throw new Error('Provider directory returned an invalid or expired provider quote.');
          }
          return {
            optionId: option.optionId,
            providerId: option.providerId,
            providerName: text(String(option.providerName || ''), 'Provider name', 120),
            capability: text(String(option.capability || capability), 'Provider capability', 120),
            amountMinor: option.amountMinor,
            currency: option.currency,
            priceUnit: text(String(option.priceUnit || 'one-time'), 'Provider price unit', 40),
            expiresAt: new Date(Date.parse(option.expiresAt)).toISOString(),
            limitations: Array.isArray(option.limitations)
              ? option.limitations.slice(0, 10).map(value => text(String(value), 'Provider limitation', 160))
              : []
          };
        });
        const request = await records.transition({
          context, productKey: PRODUCT_KEY, recordId: String(reservation.record.id),
          fromStatuses: ['discovering'], toStatus: 'options_presented', result: { options }
        });
        return { created: true, request };
      } catch (error) {
        try {
          await records.transition({
            context, productKey: PRODUCT_KEY, recordId: String(reservation.record.id),
            fromStatuses: ['discovering'], toStatus: 'discovery_failed',
            result: { discoveryFailed: true }
          });
        } catch (_) {}
        throw error;
      }
    }

    if (action === 'approve_provider_option') {
      if (payload.confirmed !== true) {
        throw new Error('Explicit customer approval is required before a provider option can be selected.');
      }
      const requestId = text(String(payload.requestId || ''), 'Provider request ID', 32);
      if (!/^\d+$/.test(requestId)) throw new TypeError('Provider request ID is invalid.');
      const optionId = text(String(payload.optionId || ''), 'Provider option ID', 80);
      const request = await records.get({ context, productKey: PRODUCT_KEY, recordId: requestId });
      if (!request || request.record_type !== PROVIDER_REQUEST_TYPE ||
          request.status !== 'options_presented') {
        throw new Error('Provider options are no longer available for approval.');
      }
      if (String(context?.actor?.telegramUserId || '') !== String(request.payload?.requesterTelegramUserId || '')) {
        throw new Error('Only the customer who requested these provider options may approve them.');
      }
      const option = request.result?.options?.find(item => item.optionId === optionId);
      if (!option || !futureExpiry(option.expiresAt, clock())) {
        throw new Error('The selected provider quote is missing or expired; request fresh options.');
      }
      const approvedAt = new Date(clock()).toISOString();
      const updated = await records.transition({
        context, productKey: PRODUCT_KEY, recordId: requestId,
        fromStatuses: ['options_presented'], toStatus: 'customer_approved',
        result: { ...request.result, selectedOptionId: optionId, customerApprovedAt: approvedAt,
          providerBindingCreated: false }
      });
      return { approved: true, providerBindingCreated: false, request: updated };
    }
    throw new Error('Unsupported media action.');
  }
  return Object.freeze({ handle });
}
module.exports = { createMediaWorkflow, validateMediaRights: rightsValid };
