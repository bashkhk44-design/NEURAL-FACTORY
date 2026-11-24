'use strict';

const crypto = require('node:crypto');

const PRODUCT_KEY = 'custom';
const RECORD_TYPE = 'custom_project_request';
const KEY = /^[A-Za-z0-9_-]{8,120}$/;
const SECRET_FIELD = /(?:token|secret|password|credential|private.?key|api.?key|authorization)/i;

function boundedText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new TypeError(label + ' is invalid.');
  }
  return value.trim();
}

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function validateNoSecrets(value, path = 'requirements') {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_FIELD.test(key)) throw new Error('Do not submit secrets or credentials in custom project requirements.');
    validateNoSecrets(child, path + '.' + key);
  }
}

function normalizeRequirements(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input))) {
    throw new TypeError('Custom project requirements must be a plain object.');
  }
  validateNoSecrets(input);
  const allowedFields = new Set(['title', 'productType', 'audience', 'features', 'constraints', 'references']);
  if (Object.keys(input).some(key => !allowedFields.has(key))) throw new TypeError('Custom project requirements contain unsupported fields.');
  const title = boundedText(input.title, 'Project title', 120);
  const productType = boundedText(input.productType, 'Product type', 80);
  const audience = boundedText(input.audience, 'Target audience', 500);
  if (!Array.isArray(input.features) || input.features.length < 1 || input.features.length > 30) {
    throw new TypeError('Provide between 1 and 30 requested features.');
  }
  const features = input.features.map((item, i) => boundedText(item, 'Feature ' + (i + 1), 240));
  const constraints = input.constraints == null ? '' : boundedText(input.constraints, 'Constraints', 1500);
  const references = input.references == null ? [] : input.references;
  if (!Array.isArray(references) || references.length > 10) throw new TypeError('At most 10 reference URLs are allowed.');
  const safeReferences = references.map((value, i) => {
    const url = boundedText(value, 'Reference ' + (i + 1), 500);
    let parsed;
    try { parsed = new URL(url); } catch { throw new TypeError('A reference URL is invalid.'); }
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new TypeError('Reference URLs must use HTTP(S) and contain no embedded credentials.');
    }
    return parsed.toString();
  });
  const normalized = { title, productType, audience, features, constraints, references: safeReferences };
  validateNoSecrets(normalized);
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > 12 * 1024) {
    throw new RangeError('Custom project requirements exceed 12 KiB.');
  }
  return normalized;
}

const REQUIREMENT_FIELDS = Object.freeze([
  'title', 'productType', 'audience', 'features', 'constraints', 'references'
]);

function requirementsFromPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TypeError('Custom project payload must be an object.');
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'requirements')) {
    return normalizeRequirements(payload.requirements);
  }
  const requirements = {};
  for (const field of REQUIREMENT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(payload, field)) requirements[field] = payload[field];
  }
  return normalizeRequirements(requirements);
}

function createCustomWorkflow({ records, authorizeOwner = null }) {
  if (!records || ['create', 'findByIdempotencyKey', 'get', 'transition'].some(k => typeof records[k] !== 'function')) {
    throw new TypeError('The shared product-engine records repository is required.');
  }

  async function getRequest(context, requestId) {
    if (!/^\d+$/.test(String(requestId || ''))) throw new TypeError('A valid custom project request ID is required.');
    const record = await records.get({ context, productKey: PRODUCT_KEY, recordId: String(requestId) });
    if (!record || record.record_type !== RECORD_TYPE) throw new Error('Custom project request was not found in this project.');
    return record;
  }

  async function handle({ action, payload = {}, context }) {
    if (!context || !context.tenant || !context.project) throw new TypeError('Verified project and tenant context is required.');

    if (action === 'submit_requirements') {
      const requirements = requirementsFromPayload(payload);
      const idempotencyKey = boundedText(payload.idempotencyKey, 'Idempotency key', 120);
      if (!KEY.test(idempotencyKey)) throw new TypeError('Idempotency key is invalid.');
      const existing = await records.findByIdempotencyKey({
        context, productKey: PRODUCT_KEY, recordType: RECORD_TYPE,
        idempotencyKey, payload: requirements
      });
      if (existing) return { created: false, request: existing };
      const created = await records.create({
        context, productKey: PRODUCT_KEY, recordType: RECORD_TYPE,
        status: 'collecting_requirements', idempotencyKey,
        payload: requirements, result: { specVersion: 0 }
      });
      return { created: created.created, request: created.record };
    }

    if (action === 'update_requirements') {
      const record = await getRequest(context, payload.requestId);
      if (record.status !== 'collecting_requirements') {
        throw new Error('Requirements can only be changed before the specification is submitted.');
      }
      const requirements = requirementsFromPayload(payload);
      return records.transition({
        context, productKey: PRODUCT_KEY, recordId: String(record.id),
        fromStatuses: ['collecting_requirements'], toStatus: 'collecting_requirements',
        result: { specVersion: 0, requirementsUpdated: true, updatedRequirements: requirements },
        expectedUpdatedAt: record.updated_at
      });
    }

    if (action === 'submit_specification') {
      const record = await getRequest(context, payload.requestId);
      if (record.status !== 'collecting_requirements') throw new Error('Only collecting requirements can be submitted for specification.');
      const requirements = record.result?.updatedRequirements || record.payload;
      const specification = {
        schemaVersion: 1,
        projectId: String(context.project.id),
        productKey: PRODUCT_KEY,
        version: 1,
        requirements
      };
      const digest = crypto.createHash('sha256').update(canonical(specification)).digest('hex');
      return records.transition({
        context, productKey: PRODUCT_KEY, recordId: String(record.id),
        fromStatuses: ['collecting_requirements'], toStatus: 'spec_submitted',
        result: { specVersion: 1, specification, specificationSha256: digest, approvalRequired: true },
        expectedUpdatedAt: record.updated_at
      });
    }

    if (action === 'approve_specification') {
      if (typeof authorizeOwner !== 'function') throw new Error('Owner authorization is not configured; specification approval is disabled.');
      const actorId = String(context.actor?.telegramUserId || '');
      if (!/^\d+$/.test(actorId)) throw new Error('A verified owner identity is required for specification approval.');
      const record = await getRequest(context, payload.requestId);
      if (record.status !== 'spec_submitted' || !record.result?.specification ||
          !/^[a-f0-9]{64}$/.test(record.result.specificationSha256 || '')) {
        throw new Error('A submitted, integrity-checked specification is required for approval.');
      }
      const allowed = await authorizeOwner({ context, actorTelegramUserId: actorId, projectId: String(context.project.id) });
      if (allowed !== true) throw new Error('Owner authorization failed.');
      const digest = crypto.createHash('sha256').update(canonical(record.result.specification)).digest('hex');
      if (digest !== record.result.specificationSha256) throw new Error('Specification integrity verification failed.');
      return records.transition({
        context, productKey: PRODUCT_KEY, recordId: String(record.id),
        fromStatuses: ['spec_submitted'], toStatus: 'spec_approved',
        result: { ...record.result, approved: true, approvedBy: actorId, approvedAt: new Date().toISOString() },
        expectedUpdatedAt: record.updated_at
      });
    }

    throw new Error('Unsupported custom project action.');
  }

  return Object.freeze({ handle });
}

module.exports = { createCustomWorkflow, normalizeCustomRequirements: normalizeRequirements };
