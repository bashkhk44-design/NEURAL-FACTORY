'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('Telegram services request intake dispatches through the engine service and persists a tenant-scoped PostgreSQL service request', {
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
  const serviceId = 'ci-service-' + suffix;
  let clientId;
  let projectId;
  let botId;

  const replies = [];
  const bot = new Bot('123456:TEST_ONLY_SERVICES_ACCEPTANCE_TOKEN', {
    botInfo: { id: 123456, is_bot: true, first_name: 'Services Acceptance Bot', username: 'services_acceptance_test_bot' }
  });
  bot.api.config.use(async (_previous, method, payload) => {
    if (method !== 'sendMessage') throw new Error('Unexpected Telegram API method in offline acceptance test: ' + method);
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
      [ownerTelegramUserId, 'Services Telegram acceptance']);
    clientId = client.rows[0].id;
    const project = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'services', 'spec_approved') RETURNING id",
      [clientId, 'Services Telegram acceptance ' + suffix]);
    projectId = project.rows[0].id;
    const telegramBot = await pool.query(
      'INSERT INTO telegram_bots (name, username, client_id, project_id) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Services Telegram acceptance ' + suffix, 'ci_services_acceptance_' + suffix, clientId, projectId]);
    botId = telegramBot.rows[0].id;

    // Test-only readiness fixture opens this engine behind the normal runtime gate.
    // Only tenant/profile snapshot lookup is stubbed; service catalog, workflow records,
    // Telegram intake, PostgreSQL outbox, and result notification persistence are real.
    const acceptedEngines = listProductEngines().map(engine => engine.productKey === 'services'
      ? { ...engine, implementationStatus: 'implemented',
          acceptanceEvidence: ['test.services.telegram-postgres-acceptance'], unresolvedIntegrations: [] }
      : engine);
    const verifiedPool = {
      query: async (sql, params) => {
        if (String(sql).includes('JOIN LATERAL (')) {
          const snapshot = { schemaVersion: 1, projectId: String(projectId), specVersion: 1,
            profileVersion: 1, product: { key: 'services', version: 1 }, capabilities: [{ key: 'submit_request', version: 1 }] };
          return { rowCount: 1, rows: [{
            project_id: String(projectId), client_id: String(clientId),
            telegram_user_id: ownerTelegramUserId, spec_version: 1,
            capability_profile_id: '1', profile_version: 1, product_key: 'services',
            product_version: 1, snapshot, snapshot_sha256: sha256(stableJson(snapshot))
          }]};
        }
        return pool.query(sql, params);
      },
      connect: (...args) => pool.connect(...args)
    };

    const service = createProductEngineService({
      pool: verifiedPool, engines: acceptedEngines,
      authorizeOwner: async () => true
    });
    const readiness = service.engineReadiness.find(item => item.productKey === 'services');
    assert.equal(readiness.ready, true);
    assert.equal(readiness.adapterReadiness.ready, true);

    const ownerContext = {
      tenant: { clientId: String(clientId), telegramUserId: ownerTelegramUserId },
      actor: { telegramUserId: ownerTelegramUserId },
      project: { id: String(projectId) }
    };
    await service.serviceCatalog.createService({
      context: ownerContext, serviceId, title: 'Acceptance internal service',
      description: 'Owner-operated service acceptance fixture', amountMinor: 3200, currency: 'TRY'
    });

    const conversationRepository = createProductEngineConversationRepository({ pool: verifiedPool });
    const conversations = createProductEngineConversationController({
      repository: conversationRepository,
      resolveServerValues: async ({ scope, schema }) => {
        assert.equal(scope.projectId, String(projectId));
        if (schema.productKey === 'services' && schema.action === 'submit_request') {
          const catalog = await service.serviceCatalog.listServices({
            context: { tenant: { clientId: String(clientId), telegramUserId: ownerTelegramUserId },
              project: { id: String(projectId) } }
          });
          assert.ok(catalog.some(item => item.serviceId === serviceId && item.isActive));
          return { serviceId };
        }
        return {};
      }
    });
    registerCustomerBotHandlers(bot, {
      id: Number(botId), project_id: Number(projectId), client_id: Number(clientId),
      name: 'Services Telegram acceptance'
    }, {
      propagateErrors: true,
      productEngineTelegramRuntime: { conversations, conversationRepository, service },
      resolveCustomerEngine: productKey => productKey === 'services'
        ? acceptedEngines.find(engine => engine.productKey === 'services') : getProductEngine(productKey)
    });

    await bot.handleUpdate(update(935000001, '/engine services submit_request'));
    assert.equal(replies.at(-1), 'اشرح الخدمة المطلوبة.');
    const description = 'أحتاج إعداد صفحة حجز لخدمة صيانة منزلية مع تحديد الموعد.';
    await bot.handleUpdate(update(935000002, description));
    assert.equal(replies.at(-1), 'تم تسجيل طلبك في طابور التنفيذ.');

    const scope = { botId: String(botId), projectId: String(projectId),
      clientId: String(clientId), telegramUserId: ownerTelegramUserId };
    const session = await conversationRepository.getSession(scope);
    assert.equal(session.status, 'completed');
    assert.equal(session.state.serverValues.serviceId, serviceId);
    assert.equal(session.state.answers.description, description);

    const worker = createProductEngineConversationOutboxWorker({
      repository: conversationRepository,
      dispatch: createConversationOutboxDispatch(service),
      workerId: 'services-telegram-acceptance', batchSize: 5, leaseSeconds: 10,
      heartbeatIntervalMs: 1000, formatResultNotification: formatProductEngineResultNotification,
      logger: { error() {} }
    });
    const batch = await worker.processBatch();
    assert.equal(batch.claimed, 1);
    assert.equal(batch.delivered, 1);
    assert.equal(batch.retried, 0);

    const records = await pool.query(
      "SELECT record_type, status, payload FROM product_engine_records WHERE project_id = $1 AND client_id = $2 AND product_key = 'services'",
      [projectId, clientId]);
    assert.equal(records.rowCount, 1);
    assert.equal(records.rows[0].record_type, 'service_request');
    assert.equal(records.rows[0].status, 'requested');
    assert.equal(records.rows[0].payload.serviceId, serviceId);
    assert.equal(records.rows[0].payload.description, description);

    const workItems = await pool.query(
      'SELECT id FROM service_work_items WHERE project_id = $1 AND client_id = $2',
      [projectId, clientId]);
    assert.equal(workItems.rowCount, 0, 'submitting a request must not silently execute or accept paid work');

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
    assert.match(notifications.rows[0].payload.message, /service_request|الخدمة|طلب/i);
  } finally {
    if (botId) {
      await pool.query('DELETE FROM product_engine_result_notifications WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_outbox WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_update_receipts WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_sessions WHERE bot_id = $1', [botId]);
    }
    if (projectId) {
      await pool.query("DELETE FROM product_engine_records WHERE project_id = $1 AND product_key = 'services'", [projectId]);
    }
    if (botId) {
      await pool.query('DELETE FROM telegram_bots WHERE id = $1', [botId]);
    }
    if (projectId) {
      await pool.query('DELETE FROM service_catalog WHERE project_id = $1 AND service_code = $2', [projectId, serviceId]);
      await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    }
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
  }
});
