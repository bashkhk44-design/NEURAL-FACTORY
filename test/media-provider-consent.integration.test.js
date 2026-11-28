'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('media provider discovery, retry, tenant isolation, and explicit approval persist on disposable PostgreSQL', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { createProductEngineRecords } = require('../product-engine-records');
  const { createMediaWorkflow } = require('../product-engine-workflows/media');
  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const ownerTelegramUserId = String(700000000000 + Math.floor(Math.random() * 80000000000));
  const outsiderTelegramUserId = String(Number(ownerTelegramUserId) + 1);
  let clientId;
  let projectId;
  let outsiderClientId;
  let outsiderProjectId;
  let providerCalls = 0;
  let bindingCalls = 0;

  try {
    pool.options.ssl = false;
    const owner = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [ownerTelegramUserId, 'Media provider consent owner']);
    clientId = owner.rows[0].id;
    const project = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'media', 'spec_approved') RETURNING id",
      [clientId, 'Media provider consent ' + suffix]);
    projectId = project.rows[0].id;

    const outsider = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [outsiderTelegramUserId, 'Media provider outsider']);
    outsiderClientId = outsider.rows[0].id;
    const outsiderProject = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'media', 'spec_approved') RETURNING id",
      [outsiderClientId, 'Media provider outsider ' + suffix]);
    outsiderProjectId = outsiderProject.rows[0].id;

    const context = {
      tenant: { clientId: String(clientId), telegramUserId: ownerTelegramUserId },
      actor: { telegramUserId: ownerTelegramUserId },
      project: { id: String(projectId) }
    };
    const outsiderContext = {
      tenant: { clientId: String(outsiderClientId), telegramUserId: outsiderTelegramUserId },
      actor: { telegramUserId: outsiderTelegramUserId },
      project: { id: String(outsiderProjectId) }
    };
    const records = createProductEngineRecords({ pool });
    const providerDirectory = {
      async discoverOptions() {
        providerCalls++;
        if (providerCalls === 1) throw new Error('temporary directory outage');
        return [{
          optionId: 'option-' + suffix,
          providerId: 'provider-' + suffix,
          providerName: 'Test provider',
          capability: 'subtitle delivery',
          amountMinor: 250,
          currency: 'USD',
          priceUnit: 'per-title',
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
          limitations: ['Test-only option']
        }];
      },
      async bind() { bindingCalls++; throw new Error('Binding must never be called in this workflow.'); }
    };
    const workflow = createMediaWorkflow({ records, providerDirectory });

    const payload = {
      capability: 'subtitle delivery',
      territory: 'TR',
      requirements: 'Turkish subtitles',
      idempotencyKey: 'media-provider-' + suffix
    };
    await assert.rejects(workflow.handle({
      action: 'request_provider_options', context, payload
    }), /temporary directory outage/);
    const failed = await records.findByIdempotencyKey({
      context, productKey: 'media', recordType: 'media_provider_request',
      idempotencyKey: payload.idempotencyKey,
      payload: { capability: payload.capability, territory: payload.territory, requirements: payload.requirements, requesterTelegramUserId: ownerTelegramUserId }
    });
    assert.equal(failed.status, 'discovery_failed');

    const discovered = await workflow.handle({
      action: 'request_provider_options', context, payload
    });
    assert.equal(discovered.created, true);
    assert.equal(discovered.request.status, 'options_presented');
    assert.equal(discovered.request.result.options[0].amountMinor, 250);
    assert.equal(discovered.request.result.options[0].currency, 'USD');
    assert.equal(providerCalls, 2);

    await assert.rejects(workflow.handle({
      action: 'approve_provider_option',
      context: outsiderContext,
      payload: { requestId: String(discovered.request.id), optionId: 'option-' + suffix, confirmed: true }
    }), /no longer available for approval/);

    const otherActorContext = {
      ...context,
      actor: { telegramUserId: String(Number(ownerTelegramUserId) + 2) }
    };
    await assert.rejects(workflow.handle({
      action: 'approve_provider_option',
      context: otherActorContext,
      payload: { requestId: String(discovered.request.id), optionId: 'option-' + suffix, confirmed: true }
    }), /Only the customer who requested/);

    await assert.rejects(workflow.handle({
      action: 'approve_provider_option',
      context,
      payload: { requestId: String(discovered.request.id), optionId: 'option-' + suffix, confirmed: false }
    }), /Explicit customer approval/);

    const approved = await workflow.handle({
      action: 'approve_provider_option',
      context,
      payload: { requestId: String(discovered.request.id), optionId: 'option-' + suffix, confirmed: true }
    });
    assert.equal(approved.request.status, 'customer_approved');
    assert.equal(approved.providerBindingCreated, false);
    assert.equal(approved.request.result.providerBindingCreated, false);
    assert.equal(bindingCalls, 0);

    const duplicate = await workflow.handle({
      action: 'request_provider_options', context, payload
    });
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.request.status, 'customer_approved');
    assert.equal(providerCalls, 2);
  } finally {
    if (projectId) {
      await pool.query("DELETE FROM product_engine_records WHERE project_id = $1 AND record_type = 'media_provider_request'", [projectId]);
      await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    }
    if (outsiderProjectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [outsiderProjectId]);
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    if (outsiderClientId) await pool.query('DELETE FROM clients WHERE id = $1', [outsiderClientId]);
  }
});
