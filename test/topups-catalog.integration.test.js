'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('native top-up catalog preserves quote snapshots and requires real evidence before fulfilment or refund', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { createProductEngineRecords } = require('../product-engine-records');
  const { createTopupsCatalog } = require('../topups-catalog');
  const { createTopupsWorkflow } = require('../product-engine-workflows/topups');
  const { createProductEngineManualOperationsTelegram } = require('../product-engine-manual-operations-telegram');
  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const ownerTelegramUserId = String(760000000000 + Math.floor(Math.random() * 30000000000));
  let clientId;
  let projectId;
  let otherClientId;
  let otherProjectId;
  try {
    pool.options.ssl = false;
    const owner = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [ownerTelegramUserId, 'Top-up owner']
    );
    clientId = owner.rows[0].id;
    const project = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'topups', 'spec_approved') RETURNING id`,
      [clientId, 'Top-up project ' + suffix]
    );
    projectId = project.rows[0].id;
    const otherTelegramUserId = String(Number(ownerTelegramUserId) + 1);
    const other = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [otherTelegramUserId, 'Other top-up tenant']
    );
    otherClientId = other.rows[0].id;
    const otherProject = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'topups', 'spec_approved') RETURNING id`,
      [otherClientId, 'Other top-up project ' + suffix]
    );
    otherProjectId = otherProject.rows[0].id;

    const context = {
      tenant: { clientId: String(clientId), telegramUserId: ownerTelegramUserId },
      actor: { telegramUserId: ownerTelegramUserId },
      project: { id: String(projectId) }
    };
    const otherContext = {
      tenant: { clientId: String(otherClientId), telegramUserId: otherTelegramUserId },
      actor: { telegramUserId: otherTelegramUserId },
      project: { id: String(otherProjectId) }
    };
    const authorizeOwner = async ({ context: supplied, actorTelegramUserId, projectId: target }) =>
      supplied?.tenant?.telegramUserId === actorTelegramUserId &&
      supplied?.actor?.telegramUserId === actorTelegramUserId &&
      supplied?.project?.id === target &&
      actorTelegramUserId === ownerTelegramUserId;
    const catalog = createTopupsCatalog({
      pool, authorizeOwner,
      authorizeStaff: async () => false
    });
    const unsafeOfferId = 'unsafe-' + suffix;
    await assert.rejects(catalog.createOffer({
      context, offerId: unsafeOfferId, title: 'Unsafe offer',
      description: 'Bearer abc.def.ghi', amountMinor: 500, currency: 'TRY'
    }), /must not contain credentials or secrets/);
    const unsafeOffer = await pool.query(
      'SELECT id FROM topup_offers WHERE project_id = $1 AND offer_code = $2',
      [projectId, unsafeOfferId]);
    assert.equal(unsafeOffer.rowCount, 0);

    const offerId = 'credit-' + suffix;
    await catalog.createOffer({
      context, offerId, title: 'Game credits', description: 'Manual verified fulfilment',
      amountMinor: 500, currency: 'TRY'
    });
    const records = createProductEngineRecords({ pool });
    const workflow = createTopupsWorkflow({ records, provider: catalog });
    const idempotencyKey = 'topup-native-' + suffix;
    const quoted = await workflow.handle({
      action: 'request_quote', context,
      payload: {
        offerId, accountId: 'game-account-7788', region: 'TR',
        quantity: 2, idempotencyKey
      }
    });
    assert.equal(quoted.order.status, 'quoted');
    assert.equal(quoted.order.result.quote.amountMinor, 1000);

    await catalog.createOffer({
      context, offerId, title: 'Game credits revised',
      description: 'New price applies to future quotes',
      amountMinor: 700, currency: 'TRY'
    });
    const reconciled = await catalog.getQuoteStatus({
      context, offerId, accountId: 'game-account-7788',
      region: 'TR', quantity: 2, idempotencyKey
    });
    assert.equal(reconciled.status, 'quoted');
    assert.equal(reconciled.quote.amountMinor, 1000);

    const tamperedQuote = await workflow.handle({
      action: 'request_quote', context,
      payload: {
        offerId, accountId: 'game-account-7788', region: 'TR',
        quantity: 2, idempotencyKey: 'topup-tamper-' + suffix
      }
    });
    await records.transition({
      context, productKey: 'topups', recordId: String(tamperedQuote.order.id),
      fromStatuses: ['quoted'], toStatus: 'submitting',
      result: tamperedQuote.order.result
    });
    await assert.rejects(catalog.submit({
      context,
      order: {
        id: String(tamperedQuote.order.id), offerId, accountId: 'game-account-7788',
        region: 'US', quantity: 2, amountMinor: 1000, currency: 'TRY'
      },
      idempotencyKey: 'topup-tamper-' + suffix
    }), /details or idempotency key do not match|immutable quote snapshot/);
    const tamperedWorkItem = await pool.query(
      'SELECT id FROM topup_work_items WHERE request_record_id = $1',
      [String(tamperedQuote.order.id)]
    );
    assert.equal(tamperedWorkItem.rowCount, 0);

    const submitted = await workflow.handle({
      action: 'confirm_order', context,
      payload: { orderId: String(quoted.order.id), confirmed: true }
    });
    assert.equal(submitted.status, 'provider_pending');
    assert.equal((await catalog.getStatus({
      context, idempotencyKey, providerReference: submitted.result.providerReference
    })).status, 'pending');
    assert.equal((await catalog.getStatus({
      context: otherContext, idempotencyKey, providerReference: submitted.result.providerReference
    })).status, 'pending');

    const operationsMessages = [];
    const manualOperations = createProductEngineManualOperationsTelegram({
      pool,
      service: { topupsCatalog: catalog, manualPaymentCatalog: {} },
      isAdmin: async () => true,
      logger: { error() {} }
    });
    await manualOperations.showPending({
      from: { id: Number(ownerTelegramUserId) },
      async reply(message) { operationsMessages.push(message); }
    });
    assert.match(operationsMessages[0], /game-account-7788/);
    assert.match(operationsMessages[0], /القيمة المعتمدة: 1000 TRY/);
    assert.match(operationsMessages[0], new RegExp('/topup-complete ' + projectId + ' ' + quoted.order.id));

    await assert.rejects(catalog.transitionTopupWorkItem({
      context: { ...context, actor: { telegramUserId: '9999' } },
      requestId: String(quoted.order.id), status: 'fulfilled',
      evidenceReference: 'external-topup-actual-001'
    }), /owner or topups.manage staff authorization/);
    await assert.rejects(catalog.transitionTopupWorkItem({
      context, requestId: String(quoted.order.id), status: 'fulfilled'
    }), /real fulfilment reference/);
    await assert.rejects(catalog.transitionTopupWorkItem({
      context, requestId: String(quoted.order.id), status: 'fulfilled',
      evidenceReference: 'api_key=sk_live_12345678901234567890'
    }), /must not contain credentials or secrets/);
    await assert.rejects(catalog.transitionTopupWorkItem({
      context, requestId: String(quoted.order.id), status: 'failed',
      failureReason: 'Bearer abc.def.ghi'
    }), /must not contain credentials or secrets/);
    const pendingAfterRejectedEvidence = await pool.query(
      'SELECT status, completion_reference, failure_reason FROM topup_work_items WHERE request_record_id = $1',
      [String(quoted.order.id)]
    );
    assert.equal(pendingAfterRejectedEvidence.rows[0].status, 'pending');
    assert.equal(pendingAfterRejectedEvidence.rows[0].completion_reference, null);
    assert.equal(pendingAfterRejectedEvidence.rows[0].failure_reason, null);
    await assert.rejects(catalog.transitionTopupWorkItem({
      context: otherContext, requestId: String(quoted.order.id), status: 'fulfilled',
      evidenceReference: 'external-topup-actual-001'
    }), /owner or topups.manage staff authorization/);

    await catalog.transitionTopupWorkItem({
      context, requestId: String(quoted.order.id), status: 'fulfilled',
      evidenceReference: 'external-topup-actual-001'
    });
    const fulfilled = await workflow.handle({
      action: 'track_order', context,
      payload: { orderId: String(quoted.order.id) }
    });
    assert.equal(fulfilled.status, 'fulfilled');
    assert.equal((await catalog.getStatus({
      context, idempotencyKey, providerReference: submitted.result.providerReference
    })).status, 'fulfilled');

    const refundRequested = await workflow.handle({
      action: 'request_refund', context,
      payload: { orderId: String(quoted.order.id), confirmed: true }
    });
    assert.equal(refundRequested.status, 'refund_pending');
    const refundQueueMessages = [];
    await manualOperations.showPending({
      from: { id: Number(ownerTelegramUserId) },
      async reply(message) { refundQueueMessages.push(message); }
    });
    assert.match(refundQueueMessages[0], /طلبات استرداد الشحن/);
    assert.match(refundQueueMessages[0], new RegExp('/topup-refund-complete ' + projectId + ' ' + quoted.order.id));
    const refundKey = 'refund_' + String(quoted.order.id);
    assert.equal((await catalog.getRefundStatus({
      context, idempotencyKey: refundKey,
      providerReference: submitted.result.providerReference
    })).status, 'pending');
    await assert.rejects(catalog.transitionRefund({
      context, requestId: String(quoted.order.id), status: 'refunded'
    }), /real refund reference/);
    await assert.rejects(catalog.transitionRefund({
      context, requestId: String(quoted.order.id), status: 'refunded',
      evidenceReference: 'Bearer abc.def.ghi'
    }), /must not contain credentials or secrets/);
    const refundAfterRejectedEvidence = await pool.query(
      'SELECT refund_status, refund_reference FROM topup_work_items WHERE request_record_id = $1',
      [String(quoted.order.id)]
    );
    assert.equal(refundAfterRejectedEvidence.rows[0].refund_status, 'pending');
    assert.equal(refundAfterRejectedEvidence.rows[0].refund_reference, null);
    await catalog.transitionRefund({
      context, requestId: String(quoted.order.id), status: 'refunded',
      evidenceReference: 'external-refund-actual-001'
    });
    const refunded = await workflow.handle({
      action: 'track_order', context,
      payload: { orderId: String(quoted.order.id) }
    });
    assert.equal(refunded.status, 'refunded');
    assert.equal((await catalog.getRefundStatus({
      context, idempotencyKey: refundKey,
      providerReference: submitted.result.providerReference
    })).status, 'refunded');
    const audit = await pool.query(
      `SELECT event_type FROM project_events
       WHERE project_id = $1 AND event_type IN ('topup.work_item.transitioned','topup.refund.transitioned')`,
      [projectId]
    );
    assert.equal(audit.rows.filter(row => row.event_type === 'topup.work_item.transitioned').length, 1);
    assert.equal(audit.rows.filter(row => row.event_type === 'topup.refund.transitioned').length, 1);
  } finally {
    if (projectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    if (otherProjectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [otherProjectId]);
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    if (otherClientId) await pool.query('DELETE FROM clients WHERE id = $1', [otherClientId]);
  }
});
