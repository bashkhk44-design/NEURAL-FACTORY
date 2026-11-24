'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('top-ups workflow persists tenant-scoped lifecycle and audit events on disposable PostgreSQL', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { createProductEngineRecords } = require('../product-engine-records');
  const { createTopupsWorkflow } = require('../product-engine-workflows/topups');
  const records = createProductEngineRecords({ pool });
  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const telegramUserId = String(700000000000 + Math.floor(Math.random() * 90000000000));
  let clientId;
  let projectId;

  try {
    pool.options.ssl = false;
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [telegramUserId, 'Top-ups integration']
    );
    clientId = client.rows[0].id;

    const project = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'topups', 'spec_approved') RETURNING id`,
      [clientId, 'Top-ups integration ' + suffix]
    );
    projectId = project.rows[0].id;

    const context = {
      tenant: { clientId: String(clientId), telegramUserId },
      project: { id: String(projectId) },
      actor: { telegramUserId }
    };
    const otherTenantContext = {
      tenant: { clientId: String(clientId), telegramUserId: String(Number(telegramUserId) + 1) },
      project: { id: String(projectId) },
      actor: null
    };
    const providerCalls = [];
    const provider = {
      async quote(input) {
        providerCalls.push({ method: 'quote', input });
        return {
          offerId: input.offerId,
          title: 'Integration top-up',
          amountMinor: 2500,
          currency: 'TRY',
          expiresAt: new Date(Date.now() + 5 * 60_000).toISOString()
        };
      },
      async submit(input) {
        providerCalls.push({ method: 'submit', input });
        return { status: 'fulfilled', providerReference: 'ci-provider-' + suffix };
      }
    };
    const workflow = createTopupsWorkflow({ records, provider });
    const idempotencyKey = 'ci-topup-' + suffix;

    const quotePayload = {
      offerId: 'pubg_60',
      accountId: 'ci-player-' + suffix,
      region: 'TR',
      quantity: 1,
      idempotencyKey
    };
    const concurrentQuotes = await Promise.all([
      workflow.handle({ action: 'request_quote', context, payload: quotePayload }),
      workflow.handle({ action: 'request_quote', context, payload: quotePayload })
    ]);
    assert.equal(concurrentQuotes.filter(item => item.created).length, 1);
    assert.equal(concurrentQuotes.filter(item => !item.created).length, 1);
    const first = concurrentQuotes.find(item => item.created);
    assert.equal(first.order.status, 'quoted');
    assert.equal(first.order.product_key, 'topups');
    assert.equal(String(concurrentQuotes[0].order.id), String(concurrentQuotes[1].order.id));

    const replay = await workflow.handle({
      action: 'request_quote', context, payload: quotePayload
    });
    assert.equal(replay.created, false);
    assert.equal(String(replay.order.id), String(first.order.id));
    assert.equal(providerCalls.filter(call => call.method === 'quote').length, 1);
    assert.equal(providerCalls.find(call => call.method === 'quote').input.idempotencyKey, idempotencyKey);

    await assert.rejects(
      workflow.handle({
        action: 'track_order',
        context: otherTenantContext,
        payload: { orderId: String(first.order.id) }
      }),
      /not found in this project/
    );

    const confirmations = await Promise.allSettled([
      workflow.handle({
        action: 'confirm_order',
        context,
        payload: { orderId: String(first.order.id), confirmed: true }
      }),
      workflow.handle({
        action: 'confirm_order',
        context,
        payload: { orderId: String(first.order.id), confirmed: true }
      })
    ]);
    assert.equal(confirmations.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(confirmations.filter(item => item.status === 'rejected').length, 1);
    const fulfilled = confirmations.find(item => item.status === 'fulfilled').value;
    assert.equal(fulfilled.status, 'fulfilled');
    assert.equal(fulfilled.result.providerReference, 'ci-provider-' + suffix);
    assert.equal(providerCalls.filter(call => call.method === 'submit').length, 1);

    const persisted = await records.get({
      context, productKey: 'topups', recordId: String(first.order.id)
    });
    assert.equal(persisted.status, 'fulfilled');
    assert.equal(persisted.result.providerReference, 'ci-provider-' + suffix);

    const events = await pool.query(
      `SELECT event_type, details
       FROM project_events
       WHERE project_id = $1
         AND details->>'recordId' = $2
         AND event_type IN ('product_engine.record_created', 'product_engine.record_transitioned')
       ORDER BY id`,
      [projectId, String(first.order.id)]
    );
    assert.deepEqual(events.rows.map(row => row.event_type), [
      'product_engine.record_created',
      'product_engine.record_transitioned',
      'product_engine.record_transitioned',
      'product_engine.record_transitioned'
    ]);
    assert.equal(events.rows[0].details.actorTelegramUserId, telegramUserId);
    assert.equal(events.rows[1].details.toStatus, 'quoted');
    assert.equal(events.rows[2].details.toStatus, 'submitting');
    assert.equal(events.rows[3].details.toStatus, 'fulfilled');
    assert.equal(events.rows[3].details.actorTelegramUserId, telegramUserId);
  } finally {
    if (clientId) {
      await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    }
    await pool.end();
  }
});
