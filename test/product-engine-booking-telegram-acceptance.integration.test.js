'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('Telegram booking availability intake dispatches through the engine service and PostgreSQL outbox', {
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
  const ownerTelegramUserId = String(700000000000 + Math.floor(Math.random() * 90000000000));
  const serviceId = 'ci-booking-' + suffix;
  let clientId, projectId, botId;
  const replies = [];
  const bot = new Bot('123456:TEST_ONLY_BOOKING_ACCEPTANCE_TOKEN', {
    botInfo: { id: 123456, is_bot: true, first_name: 'Booking Acceptance Bot', username: 'booking_acceptance_test_bot' }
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
      [ownerTelegramUserId, 'Booking Telegram acceptance']);
    clientId = client.rows[0].id;
    const project = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'booking', 'spec_approved') RETURNING id",
      [clientId, 'Booking Telegram acceptance ' + suffix]);
    projectId = project.rows[0].id;
    const telegramBot = await pool.query(
      'INSERT INTO telegram_bots (name, username, client_id, project_id) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Booking Telegram acceptance ' + suffix, 'ci_booking_acceptance_' + suffix, clientId, projectId]);
    botId = telegramBot.rows[0].id;

    const acceptedEngines = listProductEngines().map(engine => engine.productKey === 'booking'
      ? { ...engine, implementationStatus: 'implemented',
          acceptanceEvidence: ['test.booking.telegram-postgres-acceptance'], unresolvedIntegrations: [] }
      : engine);
    const verifiedPool = {
      query: async (sql, params) => {
        if (String(sql).includes('JOIN LATERAL (')) {
          const snapshot = { schemaVersion: 1, projectId: String(projectId), specVersion: 1,
            profileVersion: 1, product: { key: 'booking', version: 1 }, capabilities: [{ key: 'search_availability', version: 1 }] };
          return { rowCount: 1, rows: [{
            project_id: String(projectId), client_id: String(clientId),
            telegram_user_id: ownerTelegramUserId, spec_version: 1,
            capability_profile_id: '1', profile_version: 1, product_key: 'booking',
            product_version: 1, snapshot, snapshot_sha256: sha256(stableJson(snapshot))
          }]};
        }
        return pool.query(sql, params);
      },
      connect: (...args) => pool.connect(...args)
    };

    const future = new Date(Date.now() + 86400000).toISOString();
    const bookingAdapter = {
      searchAvailability: async ({ context, serviceId: requestedService, from, to }) => {
        assert.equal(String(context.project.id), String(projectId));
        assert.equal(requestedService, serviceId);
        assert.ok(Date.parse(to) > Date.parse(from));
        return [{ slotId: 'slot_' + suffix, startsAt: future,
          endsAt: new Date(Date.parse(future) + 3600000).toISOString(),
          amountMinor: 2500, currency: 'TRY' }];
      },
      reserveSlot: async () => ({ status: 'pending' }),
      confirmHold: async () => ({ status: 'pending' }),
      getReservationStatus: async () => ({ status: 'pending' }),
      cancelReservation: async () => ({ status: 'pending' })
    };
    const service = createProductEngineService({
      pool: verifiedPool, engines: acceptedEngines, adapters: { booking: bookingAdapter },
      authorizeOwner: async () => true
    });
    const readiness = service.engineReadiness.find(item => item.productKey === 'booking');
    assert.equal(readiness.ready, true);
    assert.equal(readiness.adapterReadiness.ready, true);

    const conversationRepository = createProductEngineConversationRepository({ pool: verifiedPool });
    const conversations = createProductEngineConversationController({
      repository: conversationRepository,
      resolveServerValues: async ({ scope, schema }) => {
        assert.equal(scope.projectId, String(projectId));
        if (schema.productKey === 'booking' && schema.action === 'search_availability') {
          return { serviceId };
        }
        return {};
      }
    });
    registerCustomerBotHandlers(bot, {
      id: Number(botId), project_id: Number(projectId), client_id: Number(clientId),
      name: 'Booking Telegram acceptance'
    }, {
      propagateErrors: true,
      productEngineTelegramRuntime: { conversations, conversationRepository, service },
      resolveCustomerEngine: productKey => productKey === 'booking'
        ? acceptedEngines.find(engine => engine.productKey === 'booking') : getProductEngine(productKey)
    });

    await bot.handleUpdate(update(934000001, '/engine booking search_availability'));
    assert.equal(replies.at(-1), 'أدخل وقت البداية بصيغة ISO 8601 مع المنطقة الزمنية.');
    const from = new Date(Date.now() + 12 * 3600000).toISOString();
    const to = new Date(Date.now() + 36 * 3600000).toISOString();
    await bot.handleUpdate(update(934000002, from));
    assert.equal(replies.at(-1), 'أدخل وقت النهاية بصيغة ISO 8601 مع المنطقة الزمنية.');
    await bot.handleUpdate(update(934000003, to));
    assert.equal(replies.at(-1), 'تم تسجيل طلبك في طابور التنفيذ.');

    const scope = { botId: String(botId), projectId: String(projectId),
      clientId: String(clientId), telegramUserId: ownerTelegramUserId };
    const session = await conversationRepository.getSession(scope);
    assert.equal(session.status, 'completed');
    assert.equal(session.state.serverValues.serviceId, serviceId);
    assert.equal(session.state.answers.from, from);
    assert.equal(session.state.answers.to, to);

    const worker = createProductEngineConversationOutboxWorker({
      repository: conversationRepository,
      dispatch: createConversationOutboxDispatch(service),
      workerId: 'booking-telegram-acceptance', batchSize: 5, leaseSeconds: 10,
      heartbeatIntervalMs: 1000, formatResultNotification: formatProductEngineResultNotification,
      logger: { error() {} }
    });
    const batch = await worker.processBatch();
    assert.equal(batch.claimed, 1);
    assert.equal(batch.delivered, 1);
    assert.equal(batch.retried, 0);

    const records = await pool.query(
      "SELECT record_type, status, result FROM product_engine_records WHERE project_id = $1 AND product_key = 'booking'",
      [projectId]);
    assert.equal(records.rowCount, 0, 'availability search must not create a reservation record');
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
    assert.match(notifications.rows[0].payload.message, /slot_/);
  } finally {
    if (botId) {
      await pool.query('DELETE FROM product_engine_result_notifications WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_outbox WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_update_receipts WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_sessions WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM telegram_bots WHERE id = $1', [botId]);
    }
    if (projectId) {
      await pool.query('DELETE FROM product_engine_records WHERE project_id = $1', [projectId]);
      await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    }
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
  }
});
