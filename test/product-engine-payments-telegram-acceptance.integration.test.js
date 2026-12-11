'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('Telegram payment request creates a tenant-scoped manual payment intent and persists its result on PostgreSQL', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { Bot } = require('grammy');
  const { listProductEngines, getProductEngine } = require('../product-engine-registry');
  const { createProductEngineService } = require('../product-engine-service');
  const { createProductEngineConversationRepository } = require('../product-engine-conversation-repository');
  const { createProductEngineConversationController } = require('../product-engine-conversation-controller');
  const { createProductEngineConversationOutboxWorker } = require('../product-engine-conversation-outbox-worker');
  const { createConversationOutboxDispatch } = require('../product-engine-telegram-runtime');
  const { formatProductEngineResultNotification } = require('../product-engine-result-notification-format');
  const { registerCustomerBotHandlers } = require('../customer-bot');
  const { stableJson, sha256 } = require('../product-engine-runtime');

  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  // Keep references opaque: a long all-numeric suffix can legitimately pass Luhn
  // and be rejected by the payment credential guard, making this test flaky.
  const safeReference = 'ci-reference-' + BigInt(suffix).toString(36);
  const ownerTelegramUserId = String(740000000000 + Math.floor(Math.random() * 50000000000));
  let clientId, projectId, botId;
  const replies = [];
  const bot = new Bot('123456:TEST_ONLY_PAYMENTS_ACCEPTANCE_TOKEN', {
    botInfo: { id: 123456, is_bot: true, first_name: 'Payments Acceptance Bot', username: 'payments_acceptance_test_bot' }
  });
  bot.api.config.use(async (_previous, method, payload) => {
    if (method !== 'sendMessage') throw new Error('Unexpected Telegram API method: ' + method);
    replies.push(payload.text);
    return { ok: true, result: { message_id: replies.length, date: 1,
      chat: { id: Number(payload.chat_id), type: 'private' }, text: payload.text } };
  });

  function update(updateId, text) {
    const command = text.split(/\s+/, 1)[0];
    return { update_id: updateId, message: {
      message_id: updateId, date: 1,
      from: { id: Number(ownerTelegramUserId), is_bot: false, first_name: 'Acceptance' },
      chat: { id: Number(ownerTelegramUserId), type: 'private' }, text,
      ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: command.length }] } : {})
    }};
  }

  try {
    pool.options.ssl = false;
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [ownerTelegramUserId, 'Payments Telegram acceptance']);
    clientId = client.rows[0].id;
    const project = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'payments', 'spec_approved') RETURNING id",
      [clientId, 'Payments Telegram acceptance ' + suffix]);
    projectId = project.rows[0].id;
    const telegramBot = await pool.query(
      'INSERT INTO telegram_bots (name, username, client_id, project_id) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Payments Telegram acceptance ' + suffix, 'ci_payments_acceptance_' + suffix, clientId, projectId]);
    botId = telegramBot.rows[0].id;

    // This test-only fixture bypasses production capability/profile lookup.
    // Payment workflow, manual payment catalog, Telegram handlers, PostgreSQL records and outbox are real.
    const acceptedEngines = listProductEngines().map(engine => engine.productKey === 'payments'
      ? { ...engine, implementationStatus: 'implemented',
          acceptanceEvidence: ['test.payments.telegram-postgres-acceptance'], unresolvedIntegrations: [] }
      : engine);
    const verifiedPool = {
      query: async (sql, params) => {
        if (String(sql).includes('JOIN LATERAL (')) {
          const snapshot = { schemaVersion: 1, projectId: String(projectId), specVersion: 1,
            profileVersion: 1, product: { key: 'payments', version: 1 }, capabilities: [{ key: 'create_payment', version: 1 }] };
          return { rowCount: 1, rows: [{
            project_id: String(projectId), client_id: String(clientId),
            telegram_user_id: ownerTelegramUserId, spec_version: 1,
            capability_profile_id: '1', profile_version: 1, product_key: 'payments',
            product_version: 1, snapshot, snapshot_sha256: sha256(stableJson(snapshot))
          }]};
        }
        return pool.query(sql, params);
      },
      connect: (...args) => pool.connect(...args)
    };
    const service = createProductEngineService({
      pool: verifiedPool, engines: acceptedEngines,
      authorizeOwner: async input => input.actorTelegramUserId === ownerTelegramUserId
    });
    const readiness = service.engineReadiness.find(item => item.productKey === 'payments');
    assert.equal(readiness.ready, true);
    assert.equal(readiness.adapterReadiness.ready, true);
    assert.equal(service.paymentMode, 'manual_verification');

    const conversationRepository = createProductEngineConversationRepository({ pool: verifiedPool });
    const conversations = createProductEngineConversationController({ repository: conversationRepository });
    registerCustomerBotHandlers(bot, {
      id: Number(botId), project_id: Number(projectId), client_id: Number(clientId),
      name: 'Payments Telegram acceptance'
    }, {
      productEngineTelegramRuntime: { conversations, conversationRepository, service },
      resolveCustomerEngine: productKey => productKey === 'payments'
        ? acceptedEngines.find(engine => engine.productKey === 'payments') : getProductEngine(productKey)
    });

    await bot.handleUpdate(update(936000001, '/engine payments create_payment'));
    assert.equal(replies.at(-1), 'أرسل قيمة الحقل: amountMinor');
    await bot.handleUpdate(update(936000002, '1250'));
    assert.equal(replies.at(-1), 'أرسل قيمة الحقل: currency');
    await bot.handleUpdate(update(936000003, 'TRY'));
    assert.equal(replies.at(-1), 'اشرح الخدمة المطلوبة.');
    await bot.handleUpdate(update(936000004, 'Acceptance manual payment'));
    assert.equal(replies.at(-1), 'أرسل قيمة الحقل: reference');
    await bot.handleUpdate(update(936000005, safeReference));
    assert.equal(replies.at(-1), 'تم تسجيل طلبك في طابور التنفيذ.');

    const scope = { botId: String(botId), projectId: String(projectId),
      clientId: String(clientId), telegramUserId: ownerTelegramUserId };
    const session = await conversationRepository.getSession(scope);
    assert.equal(session.status, 'completed');
    assert.deepEqual(session.state.answers, {
      amountMinor: 1250, currency: 'TRY',
      description: 'Acceptance manual payment',
      reference: safeReference
    });

    const worker = createProductEngineConversationOutboxWorker({
      repository: conversationRepository, dispatch: createConversationOutboxDispatch(service),
      workerId: 'payments-telegram-acceptance', batchSize: 5, leaseSeconds: 10,
      heartbeatIntervalMs: 1000, formatResultNotification: formatProductEngineResultNotification,
      logger: { error() {} }
    });
    const batch = await worker.processBatch();
    assert.equal(batch.claimed, 1);
    assert.equal(batch.delivered, 1);
    assert.equal(batch.retried, 0);

    const records = await pool.query(
      "SELECT id, status, payload, result FROM product_engine_records WHERE project_id = $1 AND client_id = $2 AND product_key = 'payments' AND record_type = 'payment'",
      [projectId, clientId]);
    assert.equal(records.rowCount, 1);
    assert.equal(records.rows[0].status, 'pending');
    assert.equal(records.rows[0].payload.amountMinor, 1250);
    assert.equal(records.rows[0].payload.currency, 'TRY');
    assert.equal(records.rows[0].payload.description, 'Acceptance manual payment');
    assert.equal(records.rows[0].result.checkoutUrl, null);

    const intents = await pool.query(
      'SELECT status, amount_minor, currency, idempotency_key, provider_reference FROM manual_payment_intents WHERE project_id = $1 AND client_id = $2 AND payment_record_id = $3',
      [projectId, clientId, records.rows[0].id]);
    assert.equal(intents.rowCount, 1);
    assert.equal(intents.rows[0].status, 'pending');
    assert.equal(Number(intents.rows[0].amount_minor), 1250);
    assert.equal(intents.rows[0].currency, 'TRY');
    assert.equal(intents.rows[0].idempotency_key, 'payment_' + records.rows[0].id);
    assert.match(intents.rows[0].provider_reference, /^manual-payment-/);

    const outbox = await pool.query(
      'SELECT status, attempts FROM product_engine_conversation_outbox WHERE bot_id = $1', [botId]);
    assert.equal(outbox.rowCount, 1);
    assert.equal(outbox.rows[0].status, 'delivered');
    assert.equal(Number(outbox.rows[0].attempts), 1);
    const notifications = await pool.query(
      'SELECT notification_kind, payload, status FROM product_engine_result_notifications WHERE bot_id = $1', [botId]);
    assert.equal(notifications.rowCount, 1);
    assert.equal(notifications.rows[0].notification_kind, 'execution_result');
    assert.equal(notifications.rows[0].status, 'pending');
    assert.match(notifications.rows[0].payload.message, /قيد التحقق|قيد المعالجة/);
  } finally {
    if (botId) {
      await pool.query('DELETE FROM product_engine_result_notifications WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_outbox WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_update_receipts WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_sessions WHERE bot_id = $1', [botId]);
      // Payment intents reference payment records; records RESTRICT deletion of their bot.
      // Clean up in dependency order before deleting this disposable bot fixture.
      await pool.query('DELETE FROM manual_payment_intents WHERE project_id = $1', [projectId]);
      await pool.query('DELETE FROM product_engine_records WHERE project_id = $1', [projectId]);
      await pool.query('DELETE FROM telegram_bots WHERE id = $1', [botId]);
    }
    if (projectId) {
      await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    }
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
  }
});
