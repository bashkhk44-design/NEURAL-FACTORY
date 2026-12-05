'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCustomWorkflow } = require('../product-engine-workflows/custom');

const context = { tenant: { clientId: '9', telegramUserId: '7001' }, project: { id: '41' } };
const requirements = {
  title: 'Restaurant ordering bot',
  productType: 'Telegram bot',
  audience: 'Local restaurant customers',
  features: ['Browse menu', 'Place an order', 'Track order'],
  constraints: 'Arabic interface',
  references: ['https://example.com/brief']
};

function fixture({ authorizeOwner = async () => true, raceBeforeTransition = false } = {}) {
  const rows = new Map();
  let next = 1;
  let projectStatus = 'collecting_requirements';
  let specVersion = 0;
  let jobId = 500;
  let specInserted = false;
  let jobInserted = false;
  const pool = {
    async query() { return { rowCount: 0, rows: [] }; },
    async connect() {
      return {
        async query(sql, params = []) {
          const query = String(sql).replace(/\s+/g, ' ').trim();
          if (query === 'BEGIN' || query === 'COMMIT' || query === 'ROLLBACK') return { rowCount: 0, rows: [] };
          if (query.includes('FROM client_projects p') && query.includes('FOR UPDATE OF p')) {
            return { rowCount: 1, rows: [{ id: '41', client_id: '9', name: 'Test project', business_type: 'other', status: projectStatus, telegram_user_id: '7001' }] };
          }
          if (query.includes('FROM product_engine_records') && query.includes('FOR UPDATE')) {
            const row = rows.get(String(params[0]));
            return row ? { rowCount: 1, rows: [{ ...row, project_id: '41', client_id: '9', product_key: 'custom', result: structuredClone(row.result) }] } : { rowCount: 0, rows: [] };
          }
          if (query.includes('SELECT COALESCE(MAX(version), 0) + 1')) {
            return { rowCount: 1, rows: [{ next_version: String(specVersion + 1) }] };
          }
          if (query.includes('INSERT INTO project_specs')) {
            specVersion = Number(params[1]); specInserted = true;
            return { rowCount: 1, rows: [] };
          }
          if (query.includes('UPDATE client_projects')) {
            if (projectStatus !== 'collecting_requirements') return { rowCount: 0, rows: [] };
            projectStatus = 'spec_approved'; return { rowCount: 1, rows: [{ id: '41' }] };
          }
          if (query.includes('INSERT INTO project_ai_jobs')) {
            jobInserted = true; return { rowCount: 1, rows: [{ id: String(jobId), status: 'queued' }] };
          }
          if (query.includes("spec->'customApproval'")) {
            return specInserted ? { rowCount: 1, rows: [{ version: specVersion, spec: {} }] } : { rowCount: 0, rows: [] };
          }
          if (query.includes('FROM project_ai_jobs') && query.includes('SELECT id, status')) {
            return jobInserted ? { rowCount: 1, rows: [{ id: String(jobId), status: 'queued' }] } : { rowCount: 0, rows: [] };
          }
          throw new Error('Unexpected custom approval SQL: ' + query);
        },
        release() {}
      };
    }
  };
  const records = {
    async findByIdempotencyKey({ idempotencyKey, payload }) {
      const row = [...rows.values()].find(item => item.idempotency_key === idempotencyKey);
      if (row && JSON.stringify(row.payload) !== JSON.stringify(payload)) {
        throw new Error('Idempotency key was already used for a different request.');
      }
      return row || null;
    },
    async create(input) {
      const prior = [...rows.values()].find(item => item.idempotency_key === input.idempotencyKey);
      if (prior) return { created: false, record: prior };
      const record = { id: String(next++), record_type: input.recordType,
        status: input.status, idempotency_key: input.idempotencyKey,
        payload: input.payload, result: input.result, updated_at: '2026-11-23T01:00:00.000Z' };
      rows.set(record.id, record);
      return { created: true, record };
    },
    async get({ recordId }) {
      const record = rows.get(String(recordId));
      if (!record) return null;
      const snapshot = { ...record, payload: structuredClone(record.payload), result: structuredClone(record.result) };
      if (raceBeforeTransition) {
        record.updated_at = '2026-11-23T01:00:01.000Z';
        raceBeforeTransition = false;
      }
      return snapshot;
    },
    async transition(input) {
      const record = rows.get(String(input.recordId));
      if (!record || !input.fromStatuses.includes(record.status)) throw new Error('Invalid state transition.');
      if (input.expectedUpdatedAt != null && record.updated_at !== input.expectedUpdatedAt) {
        throw new Error('Record changed since it was read; retry with the latest version.');
      }
      record.status = input.toStatus;
      record.result = input.result;
      record.updated_at = '2026-11-23T01:00:02.000Z';
      return record;
    }
  };
  return { workflow: createCustomWorkflow({ records, pool, authorizeOwner }), rows,
    state: () => ({ projectStatus, specVersion, specInserted, jobInserted }) };
}

async function createRequest(workflow) {
  return workflow.handle({ action: 'submit_requirements', context,
    payload: { requirements, idempotencyKey: 'custom-request-001' } });
}

test('custom requirements intake is bounded, idempotent and project-record based', async () => {
  const { workflow, rows } = fixture();
  const first = await createRequest(workflow);
  const replay = await createRequest(workflow);
  assert.equal(first.created, true);
  assert.equal(replay.created, false);
  assert.equal(rows.size, 1);
  assert.equal(first.request.status, 'collecting_requirements');
});

test('custom workflow accepts the canonical flat conversation payload for intake and updates', async () => {
  const { workflow, rows } = fixture();
  const flat = { ...requirements, idempotencyKey: 'custom-flat-0001' };
  const created = await workflow.handle({ action: 'submit_requirements', context, payload: flat });
  assert.equal(created.created, true);
  assert.deepEqual(created.request.payload, requirements);

  const changed = { ...requirements, features: ['Catalog', 'Checkout'] };
  const updated = await workflow.handle({ action: 'update_requirements', context,
    payload: { requestId: created.request.id, ...changed } });
  assert.deepEqual(updated.result.updatedRequirements, changed);
  assert.equal(rows.get(String(created.request.id)).status, 'collecting_requirements');
});

test('custom requirements reject credential-like fields, inline secrets and unsafe URLs', async () => {
  const { workflow } = fixture();
  await assert.rejects(workflow.handle({ action: 'submit_requirements', context,
    payload: { requirements: { ...requirements, apiKey: 'secret' }, idempotencyKey: 'custom-request-002' } }), /Do not submit secrets/);
  await assert.rejects(workflow.handle({ action: 'submit_requirements', context,
    payload: { requirements: { ...requirements, features: ['Use api_key=sk_test_12345678901234567890'] }, idempotencyKey: 'custom-request-inline-secret' } }), /Do not submit secrets/);
  await assert.rejects(workflow.handle({ action: 'submit_requirements', context,
    payload: { requirements: { ...requirements, references: ['javascript:alert(1)'] }, idempotencyKey: 'custom-request-003' } }), /Reference URL/);
});

test('requirements can be updated only before specification submission', async () => {
  const { workflow } = fixture();
  const { request } = await createRequest(workflow);
  const changed = { ...requirements, features: ['Browse menu', 'Pay online'] };
  const updated = await workflow.handle({ action: 'update_requirements', context,
    payload: { requestId: request.id, requirements: changed } });
  assert.equal(updated.result.updatedRequirements.features[1], 'Pay online');
  await workflow.handle({ action: 'submit_specification', context, payload: { requestId: request.id } });
  await assert.rejects(workflow.handle({ action: 'update_requirements', context,
    payload: { requestId: request.id, requirements: changed } }), /changed before/);
});

test('specification submission creates a versioned integrity hash and requires approval', async () => {
  const { workflow } = fixture();
  const { request } = await createRequest(workflow);
  const submitted = await workflow.handle({ action: 'submit_specification', context,
    payload: { requestId: request.id } });
  assert.equal(submitted.status, 'spec_submitted');
  assert.equal(submitted.result.specification.version, 1);
  assert.match(submitted.result.specificationSha256, /^[a-f0-9]{64}$/);
  assert.equal(submitted.result.approvalRequired, true);
});

test('approval fails closed without owner authorization and verified actor identity', async () => {
  const noAuth = fixture({ authorizeOwner: null });
  const { request } = await createRequest(noAuth.workflow);
  await noAuth.workflow.handle({ action: 'submit_specification', context, payload: { requestId: request.id } });
  await assert.rejects(noAuth.workflow.handle({ action: 'approve_specification', context: { ...context, actor: { telegramUserId: '88' } }, payload: { requestId: request.id } }), /Owner authorization is not configured/);

  const authorized = fixture();
  const second = await createRequest(authorized.workflow);
  await authorized.workflow.handle({ action: 'submit_specification', context, payload: { requestId: second.request.id } });
  await assert.rejects(authorized.workflow.handle({ action: 'approve_specification', context, payload: { requestId: second.request.id } }), /verified owner identity/);
});

test('only an authorized project owner can approve an intact specification and atomically queue ANALYST', async () => {
  let calls = 0;
  const { workflow, state } = fixture({ authorizeOwner: async ({ projectId, actorTelegramUserId }) => {
    calls++;
    return projectId === '41' && actorTelegramUserId === '9001';
  } });
  const { request } = await createRequest(workflow);
  await workflow.handle({ action: 'submit_specification', context, payload: { requestId: request.id } });
  const approved = await workflow.handle({ action: 'approve_specification',
    context: { ...context, actor: { telegramUserId: '9001' } }, payload: { requestId: request.id } });
  assert.equal(approved.status, 'spec_approved');
  assert.equal(approved.result.approvedBy, '9001');
  assert.equal(approved.result.platformSpecVersion, 1);
  assert.equal(approved.result.analystJobId, '500');
  assert.deepEqual(state(), { projectStatus: 'spec_approved', specVersion: 1, specInserted: true, jobInserted: true });
  const replay = await workflow.handle({ action: 'approve_specification',
    context: { ...context, actor: { telegramUserId: '9001' } }, payload: { requestId: request.id } });
  assert.equal(replay.replayed, true);
  assert.equal(replay.result.analystJobId, '500');
  assert.equal(calls, 2);
});

test('custom engine exposes no generated-code execution or deployment action', async () => {
  const { workflow } = fixture();
  await assert.rejects(workflow.handle({ action: 'execute_generated_code', context, payload: {} }), /Unsupported custom project action/);
  await assert.rejects(workflow.handle({ action: 'deploy', context, payload: {} }), /Unsupported custom project action/);
});


test('custom specification approval rejects a tampered specification hash', async () => {
  const { workflow, rows } = fixture();
  const { request } = await createRequest(workflow);
  await workflow.handle({ action: 'submit_specification', context, payload: { requestId: request.id } });
  const stored = rows.get(String(request.id));
  stored.result.specification.requirements.title = 'Tampered title';
  await assert.rejects(workflow.handle({ action: 'approve_specification',
    context: { ...context, actor: { telegramUserId: '9001' } }, payload: { requestId: request.id } }),
  /integrity verification failed/);
});

test('custom specification approval rejects an owner authorization denial', async () => {
  const { workflow } = fixture({ authorizeOwner: async () => false });
  const { request } = await createRequest(workflow);
  await workflow.handle({ action: 'submit_specification', context, payload: { requestId: request.id } });
  await assert.rejects(workflow.handle({ action: 'approve_specification',
    context: { ...context, actor: { telegramUserId: '9001' } }, payload: { requestId: request.id } }),
  /Owner authorization failed/);
});


test('custom workflow rejects a stale requirements update instead of overwriting concurrent changes', async () => {
  const { workflow, rows } = fixture({ raceBeforeTransition: true });
  const { request } = await createRequest(workflow);
  await assert.rejects(workflow.handle({ action: 'update_requirements', context,
    payload: { requestId: request.id, requirements: { ...requirements, features: ['New feature'] } } }),
  /changed since it was read/);
  assert.equal(rows.get(String(request.id)).status, 'collecting_requirements');
  assert.equal(rows.get(String(request.id)).result.updatedRequirements, undefined);
});
