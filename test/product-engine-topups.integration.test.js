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
    let timeoutAfterAcceptance = false;
    let acceptedOrderId = null;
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
        if (timeoutAfterAcceptance) {
          // Simulate a provider-side accepted side effect followed by a lost response.
          acceptedOrderId = input.order.id;
          throw new Error('Synthetic provider timeout after acceptance');
        }
        return { status: 'fulfilled', providerReference: 'ci-provider-' + suffix };
      },
      async getStatus(input) {
        providerCalls.push({ method: 'getStatus', input });
        return acceptedOrderId
          ? { status: 'fulfilled', providerReference: 'ci-accepted-' + suffix }
          : { status: 'pending', providerReference: null };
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

    // A provider can accept the order while its response is lost. Reconciliation
    // must recover the accepted result without ever submitting the same order again.
    const timeoutIdempotencyKey = 'ci-topup-timeout-' + suffix;
    const timeoutQuote = await workflow.handle({
      action: 'request_quote',
      context,
      payload: { ...quotePayload, idempotencyKey: timeoutIdempotencyKey }
    });
    assert.equal(timeoutQuote.created, true);
    assert.equal(timeoutQuote.order.status, 'quoted');

    timeoutAfterAcceptance = true;
    await assert.rejects(
      workflow.handle({
        action: 'confirm_order',
        context,
        payload: { orderId: String(timeoutQuote.order.id), confirmed: true }
      }),
      /Synthetic provider timeout after acceptance/
    );

    const ambiguous = await records.get({
      context, productKey: 'topups', recordId: String(timeoutQuote.order.id)
    });
    assert.equal(ambiguous.status, 'reconciliation_required');
    assert.equal(ambiguous.result.reconciliationRequired, true);
    assert.equal(acceptedOrderId, String(timeoutQuote.order.id));

    const recovered = await workflow.handle({
      action: 'track_order',
      context,
      payload: { orderId: String(timeoutQuote.order.id) }
    });
    assert.equal(recovered.status, 'fulfilled');
    assert.equal(recovered.result.providerReference, 'ci-accepted-' + suffix);

    const statusCallsAfterRecovery = providerCalls.filter(call => call.method === 'getStatus');
    assert.equal(statusCallsAfterRecovery.length, 1);
    assert.equal(statusCallsAfterRecovery[0].input.idempotencyKey, timeoutIdempotencyKey);

    const repeatedTrack = await workflow.handle({
      action: 'track_order',
      context,
      payload: { orderId: String(timeoutQuote.order.id) }
    });
    assert.equal(repeatedTrack.status, 'fulfilled');
    assert.equal(providerCalls.filter(call => call.method === 'getStatus').length, 1);

    await assert.rejects(
      workflow.handle({
        action: 'confirm_order',
        context,
        payload: { orderId: String(timeoutQuote.order.id), confirmed: true }
      }),
      /Only a quoted top-up order can be confirmed/
    );

    const timeoutSubmitCalls = providerCalls.filter(call =>
      call.method === 'submit' && call.input.order.id === String(timeoutQuote.order.id));
    assert.equal(timeoutSubmitCalls.length, 1, 'the accepted provider operation must never be submitted twice');

    const timeoutEvents = await pool.query(
      `SELECT details->>'toStatus' AS to_status
       FROM project_events
       WHERE project_id = $1
         AND details->>'recordId' = $2
         AND event_type = 'product_engine.record_transitioned'
       ORDER BY id`,
      [projectId, String(timeoutQuote.order.id)]
    );
    assert.deepEqual(timeoutEvents.rows.map(row => row.to_status), [
      'quoted',
      'submitting',
      'reconciliation_required',
      'fulfilled'
    ]);
  } finally {
    if (clientId) {
      await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    }
    await pool.end();
  }
});
