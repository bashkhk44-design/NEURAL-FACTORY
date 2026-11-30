'use strict';

const crypto = require('node:crypto');
const { redactSensitiveData, redactString } = require('../lib/secret-redaction');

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
    if (typeof child === 'string' && redactString(child).redacted) {
      throw new Error('Do not submit secrets or credentials in custom project requirements.');
    }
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
  const constraints = input.constraints == null || input.constraints === ''
    ? '' : boundedText(input.constraints, 'Constraints', 1500);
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

function createCustomWorkflow({ records, pool = null, authorizeOwner = null, clock = () => Date.now() }) {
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
      if (!record.result?.specification || !/^[a-f0-9]{64}$/.test(record.result.specificationSha256 || '')) {
        throw new Error('A submitted, integrity-checked specification is required for approval.');
      }
      const specification = record.result.specification;
      if (specification.schemaVersion !== 1 ||
          specification.productKey !== PRODUCT_KEY ||
          String(specification.projectId) !== String(context.project.id) ||
          !Number.isSafeInteger(specification.version) || specification.version < 1) {
        throw new Error('Custom specification identity or schema is invalid.');
      }
      const digest = crypto.createHash('sha256').update(canonical(specification)).digest('hex');
      if (digest !== record.result.specificationSha256) throw new Error('Specification integrity verification failed.');
      const allowed = await authorizeOwner({ context, actorTelegramUserId: actorId, projectId: String(context.project.id) });
      if (allowed !== true) throw new Error('Owner authorization failed.');
      if (!pool || typeof pool.connect !== 'function' || typeof pool.query !== 'function') {
        throw new Error('Atomic custom approval is unavailable because its PostgreSQL transaction pool is not configured.');
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const projectResult = await client.query(`
          SELECT p.id, p.client_id, p.name, p.business_type, p.status, c.telegram_user_id
          FROM client_projects p
          JOIN clients c ON c.id = p.client_id
          WHERE p.id = $1 AND p.client_id = $2 AND c.telegram_user_id = $3
          FOR UPDATE OF p
        `, [String(context.project.id), String(context.tenant.clientId), String(context.tenant.telegramUserId)]);
        if (projectResult.rowCount !== 1) throw new Error('Project ownership could not be verified during approval.');
        const project = projectResult.rows[0];

        const lockedRecord = await client.query(`
          SELECT id, project_id, client_id, product_key, record_type, status,
                 payload, result, updated_at::text AS updated_at
          FROM product_engine_records
          WHERE id = $1 AND project_id = $2 AND client_id = $3
            AND product_key = $4 AND record_type = $5
            AND EXISTS (
              SELECT 1 FROM clients c
              WHERE c.id = product_engine_records.client_id
                AND c.telegram_user_id = $6
            )
          FOR UPDATE
        `, [String(record.id), String(context.project.id), String(context.tenant.clientId),
          PRODUCT_KEY, RECORD_TYPE, String(context.tenant.telegramUserId)]);
        if (lockedRecord.rowCount !== 1) throw new Error('Custom request no longer belongs to this project and tenant.');
        const current = lockedRecord.rows[0];
        const currentResult = current.result || {};
        if (!currentResult.specification ||
            currentResult.specificationSha256 !== record.result.specificationSha256 ||
            crypto.createHash('sha256').update(canonical(currentResult.specification)).digest('hex') !== currentResult.specificationSha256) {
          throw new Error('The submitted specification changed before approval.');
        }

        if (current.status === 'spec_approved') {
          const existingSpec = await client.query(`
            SELECT version, spec FROM project_specs
            WHERE project_id = $1 AND status = 'approved'
              AND spec->'customApproval'->>'requestId' = $2
              AND spec->'customApproval'->>'digest' = $3
            ORDER BY version DESC LIMIT 1
          `, [String(context.project.id), String(record.id), digest]);
          if (!existingSpec.rowCount) throw new Error('Approved custom request is missing its canonical project specification.');
          const existingJob = await client.query(`
            SELECT id, status FROM project_ai_jobs
            WHERE project_id = $1 AND spec_version = $2 AND job_type = 'analysis'
          `, [String(context.project.id), Number(existingSpec.rows[0].version)]);
          if (!existingJob.rowCount) throw new Error('Approved custom request is missing its ANALYST job.');
          await client.query('COMMIT');
          return { ...current, result: { ...currentResult, platformSpecVersion: Number(existingSpec.rows[0].version), analystJobId: String(existingJob.rows[0].id) }, replayed: true };
        }
        if (current.status !== 'spec_submitted') throw new Error('Only a submitted specification can be approved.');
        if (project.status !== 'collecting_requirements') {
          throw new Error('Project is not in the collecting_requirements state; approval cannot advance it.');
        }

        const requirements = normalizeRequirements(specification.requirements);
        const versionResult = await client.query(`
          SELECT COALESCE(MAX(version), 0) + 1 AS next_version
          FROM project_specs WHERE project_id = $1
        `, [String(context.project.id)]);
        const platformSpecVersion = Number(versionResult.rows[0]?.next_version);
        if (!Number.isSafeInteger(platformSpecVersion) || platformSpecVersion < 1) {
          throw new Error('Could not allocate a valid project specification version.');
        }
        const canonicalSpec = {
          projectName: requirements.title,
          businessType: project.business_type,
          description: requirements.audience,
          features: requirements.features.join('\n'),
          buttons: '',
          payments: '',
          languagesDesign: '',
          extra: requirements.constraints,
          references: requirements.references,
          productKey: PRODUCT_KEY,
          customApproval: {
            requestId: String(record.id),
            digest,
            sourceVersion: specification.version,
            platformSpecVersion,
            approvedBy: actorId
          },
          customRequirements: requirements
        };
        const safeCanonicalSpec = redactSensitiveData(canonicalSpec).value;
        await client.query(`
          INSERT INTO project_specs (project_id, version, spec, status, approved_at)
          VALUES ($1, $2, $3::jsonb, 'approved', NOW())
        `, [String(context.project.id), platformSpecVersion, JSON.stringify(safeCanonicalSpec)]);
        const advanced = await client.query(`
          UPDATE client_projects
          SET status = 'spec_approved'
          WHERE id = $1 AND client_id = $2 AND status = 'collecting_requirements'
          RETURNING id
        `, [String(context.project.id), String(context.tenant.clientId)]);
        if (advanced.rowCount !== 1) throw new Error('Project state changed before specification approval.');

        const jobResult = await client.query(`
          INSERT INTO project_ai_jobs
            (project_id, spec_version, job_type, status, requested_by_admin)
          VALUES ($1, $2, 'analysis', 'queued', $3)
          ON CONFLICT (project_id, spec_version, job_type) DO NOTHING
          RETURNING id, status
        `, [String(context.project.id), platformSpecVersion, actorId]);
        let analystJob = jobResult.rows[0];
        if (!analystJob) {
          const existingJob = await client.query(`
            SELECT id, status FROM project_ai_jobs
            WHERE project_id = $1 AND spec_version = $2 AND job_type = 'analysis'
            FOR UPDATE
          `, [String(context.project.id), platformSpecVersion]);
          analystJob = existingJob.rows[0];
        }
        if (!analystJob) throw new Error('ANALYST job could not be created or recovered.');

        const approved = await records.transition({
          context, productKey: PRODUCT_KEY, recordId: String(record.id),
          fromStatuses: ['spec_submitted'], toStatus: 'spec_approved',
          result: {
            ...currentResult,
            approved: true,
            approvedBy: actorId,
            approvedAt: new Date(clock()).toISOString(),
            platformSpecVersion,
            analystJobId: String(analystJob.id)
          },
          expectedUpdatedAt: current.updated_at,
          transactionClient: client
        });
        await client.query('COMMIT');
        return approved;
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        throw error;
      } finally {
        client.release();
      }
    }

    throw new Error('Unsupported custom project action.');
  }

  return Object.freeze({ handle });
}

module.exports = { createCustomWorkflow, normalizeCustomRequirements: normalizeRequirements };
