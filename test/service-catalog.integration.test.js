'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('native service catalog quotes, queues, and tracks tenant-scoped owner-operated work on PostgreSQL', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { createProductEngineRecords } = require('../product-engine-records');
  const { createServiceCatalog } = require('../service-catalog');
  const { createServicesWorkflow } = require('../product-engine-workflows/services');
  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const telegramUserId = String(730000000000 + Math.floor(Math.random() * 60000000000));
  let clientId;
  let projectId;
  let otherClientId;
  let otherProjectId;
  try {
    pool.options.ssl = false;
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [telegramUserId, 'Native service integration']
    );
    clientId = client.rows[0].id;
    const project = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'services', 'spec_approved') RETURNING id`,
      [clientId, 'Native service ' + suffix]
    );
    projectId = project.rows[0].id;
    const otherTelegramUserId = String(Number(telegramUserId) + 1);
    const otherClient = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [otherTelegramUserId, 'Other service tenant']
    );
    otherClientId = otherClient.rows[0].id;
    const otherProject = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'services', 'spec_approved') RETURNING id`,
      [otherClientId, 'Other service project ' + suffix]
    );
    otherProjectId = otherProject.rows[0].id;

    const context = {
      tenant: { clientId: String(clientId), telegramUserId },
      actor: { telegramUserId },
      project: { id: String(projectId) }
    };
    const otherContext = {
      tenant: { clientId: String(otherClientId), telegramUserId: otherTelegramUserId },
      actor: { telegramUserId: otherTelegramUserId },
      project: { id: String(otherProjectId) }
    };
    const authorizeOwner = async ({ actorTelegramUserId, projectId: authorizedProject }) =>
      actorTelegramUserId === telegramUserId && authorizedProject === String(projectId);
    const catalog = createServiceCatalog({ pool, authorizeOwner });
    const serviceId = 'setup-' + suffix;
    const definition = await catalog.createService({
      context, serviceId, title: 'Store setup', description: 'Configure customer storefront',
      amountMinor: 2500, currency: 'TRY'
    });
    assert.equal(definition.serviceId, serviceId);
    assert.equal(Number(definition.amountMinor), 2500);
    assert.equal((await catalog.listServices({ context })).length, 1);
    assert.deepEqual(await catalog.listServices({ context: otherContext }), []);
    await assert.rejects(catalog.createService({
      context: { ...context, actor: { telegramUserId: '9999' } },
      serviceId: 'forbidden', title: 'Forbidden', amountMinor: 1, currency: 'TRY'
    }), /verified owner authorization/);

    const records = createProductEngineRecords({ pool });
    const workflow = createServicesWorkflow({ records, services: catalog, clock: () => Date.now() });
    const submitted = await workflow.handle({
      action: 'submit_request', context,
      payload: {
        serviceId, description: 'Set up a small online store',
        customerData: { category: 'retail' },
        idempotencyKey: 'service-request-' + suffix
      }
    });
    assert.equal(submitted.request.status, 'requested');
    const quoted = await workflow.handle({
      action: 'request_quote', context,
      payload: { requestId: String(submitted.request.id) }
    });
    assert.equal(quoted.status, 'quoted');
    assert.equal(quoted.result.quote.amountMinor, 2500);
    const accepted = await workflow.handle({
      action: 'confirm_quote', context,
      payload: { requestId: String(submitted.request.id), confirmed: true }
    });
    assert.equal(accepted.status, 'accepted');
    const reference = accepted.result.providerReference;
    assert.ok(reference);
    await pool.query(
      "UPDATE product_engine_records SET status = 'submitting' WHERE id = $1",
      [String(submitted.request.id)]
    );
    await assert.rejects(catalog.submitService({
      context,
      requestId: String(submitted.request.id),
      service: submitted.request.payload,
      quote: accepted.result.quote,
      idempotencyKey: 'different-service-key-' + suffix
    }), /idempotency key or service definition conflicts/);
    await pool.query(
      "UPDATE product_engine_records SET status = 'accepted' WHERE id = $1",
      [String(submitted.request.id)]
    );
    assert.equal((await catalog.getServiceStatus({
      context, requestId: String(submitted.request.id), providerReference: reference
    })).status, 'accepted');
    assert.equal((await catalog.getServiceStatus({
      context: otherContext, requestId: String(submitted.request.id), providerReference: reference
    })).status, 'not_found');

    await assert.rejects(catalog.transitionWorkItem({
      context: { ...context, actor: { telegramUserId: '9999' } },
      requestId: String(submitted.request.id), toStatus: 'in_progress'
    }), /owner or staff authorization/);
    await catalog.transitionWorkItem({
      context, requestId: String(submitted.request.id), toStatus: 'in_progress'
    });
    const inProgress = await workflow.handle({
      action: 'track_request', context, payload: { requestId: String(submitted.request.id) }
    });
    assert.equal(inProgress.status, 'in_progress');

    await catalog.transitionWorkItem({
      context, requestId: String(submitted.request.id), toStatus: 'delivered'
    });
    const delivered = await workflow.handle({
      action: 'track_request', context, payload: { requestId: String(submitted.request.id) }
    });
    assert.equal(delivered.status, 'delivered');
    assert.equal(delivered.result.providerStatusChecked, true);
    await assert.rejects(catalog.transitionWorkItem({
      context, requestId: String(submitted.request.id), toStatus: 'in_progress'
    }), /cannot make the requested status transition/);
  } finally {
    if (projectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    if (otherProjectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [otherProjectId]);
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    if (otherClientId) await pool.query('DELETE FROM clients WHERE id = $1', [otherClientId]);
  }
});
