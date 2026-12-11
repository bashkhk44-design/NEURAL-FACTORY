'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('Telegram store catalog intake dispatches through the real PostgreSQL engine service and persists its result notification', {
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
  let clientId;
  let projectId;
  let botId;

  const replies = [];
  const bot = new Bot('123456:TEST_ONLY_STORE_ACCEPTANCE_TOKEN', {
    botInfo: {
      id: 123456,
      is_bot: true,
      first_name: 'Store Acceptance Bot',
      username: 'store_acceptance_test_bot'
    }
  });
  bot.api.config.use(async (_previous, method, payload) => {
    if (method !== 'sendMessage') {
      throw new Error('Unexpected Telegram API method in offline acceptance test: ' + method);
    }
    replies.push(payload.text);
    return {
      ok: true,
      result: {
        message_id: replies.length,
        date: 1,
        chat: { id: Number(payload.chat_id), type: 'private' },
        text: payload.text
      }
    };
  });

  function update(updateId, text) {
    const command = text.split(/\s+/, 1)[0];
    return {
      update_id: updateId,
      message: {
        message_id: updateId,
        date: 1,
        from: { id: Number(ownerTelegramUserId), is_bot: false, first_name: 'Acceptance' },
        chat: { id: Number(ownerTelegramUserId), type: 'private' },
        text,
        ...(text.startsWith('/') ? {
          entities: [{ type: 'bot_command', offset: 0, length: command.length }]
        } : {})
      }
    };
  }

  try {
    pool.options.ssl = false;
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [ownerTelegramUserId, 'Store Telegram acceptance']
    );
    clientId = client.rows[0].id;

    const project = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'store', 'spec_approved') RETURNING id",
      [clientId, 'Store Telegram acceptance ' + suffix]
    );
    projectId = project.rows[0].id;

    const telegramBot = await pool.query(
      'INSERT INTO telegram_bots (name, username, client_id, project_id) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Store Telegram acceptance ' + suffix, 'ci_store_acceptance_' + suffix, clientId, projectId]
    );
    botId = telegramBot.rows[0].id;

    // The native browse capability is ready independently while the Store engine
    // remains contract-only. Tenant/profile lookup is stubbed; downstream Telegram,
    // catalog, workflow, records, outbox and notification paths remain real.
    const acceptedEngines = listProductEngines().map(engine => engine.productKey === 'store'
      ? {
          ...engine,
          implementationStatus: 'contract_only',
          acceptanceEvidence: ['test.store.telegram-postgres-acceptance'],
          unresolvedIntegrations: []
        }
      : engine);
    const verifiedPool = {
      query: async (sql, params) => {
        if (String(sql).includes('JOIN LATERAL (')) {
          const snapshot = {
            schemaVersion: 1,
            projectId: String(projectId),
            specVersion: 1,
            profileVersion: 1,
            product: { key: 'store', version: 1 },
            capabilities: [{ key: 'browse_products', version: 1, configuration: {} }]
          };
          return {
            rowCount: 1,
            rows: [{
              project_id: String(projectId),
              client_id: String(clientId),
              telegram_user_id: ownerTelegramUserId,
              spec_version: 1,
              capability_profile_id: '1',
              profile_version: 1,
              product_key: 'store',
              product_version: 1,
              snapshot,
              snapshot_sha256: sha256(stableJson(snapshot))
            }]
          };
        }
        return pool.query(sql, params);
      },
      connect: (...args) => pool.connect(...args)
    };

    const service = createProductEngineService({
      pool: verifiedPool,
      engines: acceptedEngines,
      authorizeOwner: async () => true
    });
    const storeReadiness = service.engineReadiness.find(item => item.productKey === 'store');
    assert.equal(storeReadiness.ready, false);
    assert.equal(storeReadiness.capabilities.browse_products.ready, true);
    assert.equal(storeReadiness.adapterReadiness.ready, true);
    await assert.rejects(service.dispatch({
      clientTelegramUserId: ownerTelegramUserId,
      projectId: String(projectId),
      productKey: 'store',
      action: 'request_checkout_quote',
      payload: {}
    }), /not enabled for runtime execution/);

    await service.storeCatalog.createProduct({
      context: {
        tenant: { clientId: String(clientId), telegramUserId: ownerTelegramUserId },
        actor: { telegramUserId: ownerTelegramUserId },
        project: { id: String(projectId) }
      },
      productId: 'ci_product_' + suffix,
      title: 'Acceptance game product',
      description: 'Disposable PostgreSQL Telegram acceptance product',
      priceMinor: 1250,
      currency: 'TRY',
      stockQuantity: 7
    });

    const conversationRepository = createProductEngineConversationRepository({ pool: verifiedPool });
    const conversations = createProductEngineConversationController({
      repository: conversationRepository
    });
    registerCustomerBotHandlers(bot, {
      id: Number(botId),
      project_id: Number(projectId),
      client_id: Number(clientId),
      name: 'Store Telegram acceptance'
    }, {
      productEngineTelegramRuntime: { conversations, conversationRepository, service },
      resolveCustomerEngine: productKey => productKey === 'store'
        ? acceptedEngines.find(engine => engine.productKey === 'store')
        : getProductEngine(productKey)
    });

    await bot.handleUpdate(update(932000001, '/engine store browse_products'));
    assert.equal(replies.at(-1), 'ما الذي تبحث عنه؟');
    await bot.handleUpdate(update(932000002, 'game'));
    assert.equal(replies.at(-1), 'تم تسجيل طلبك في طابور التنفيذ.');

    const scope = {
      botId: String(botId),
      projectId: String(projectId),
      clientId: String(clientId),
      telegramUserId: ownerTelegramUserId
    };
    const session = await conversationRepository.getSession(scope);
    assert.equal(session.status, 'completed');
    assert.deepEqual(session.state.answers, { query: 'game' });

    const worker = createProductEngineConversationOutboxWorker({
      repository: conversationRepository,
      dispatch: createConversationOutboxDispatch(service),
      workerId: 'store-telegram-acceptance',
      batchSize: 5,
      leaseSeconds: 10,
      heartbeatIntervalMs: 1000,
      formatResultNotification: formatProductEngineResultNotification,
      logger: { error() {} }
    });
    const batch = await worker.processBatch();
    assert.equal(batch.claimed, 1);
    assert.equal(batch.delivered, 1);
    assert.equal(batch.retried, 0);

    const products = await pool.query(
      'SELECT product_code, title, price_minor, currency, available_quantity FROM store_products WHERE project_id = $1 AND product_code = $2',
      [projectId, 'ci_product_' + suffix]
    );
    assert.equal(products.rowCount, 1);
    assert.equal(products.rows[0].title, 'Acceptance game product');
    assert.equal(Number(products.rows[0].price_minor), 1250);
    assert.equal(products.rows[0].currency, 'TRY');
    assert.equal(Number(products.rows[0].available_quantity), 7);

    const outbox = await pool.query(
      'SELECT status, attempts FROM product_engine_conversation_outbox WHERE bot_id = $1',
      [botId]
    );
    assert.equal(outbox.rowCount, 1);
    assert.equal(outbox.rows[0].status, 'delivered');
    assert.equal(Number(outbox.rows[0].attempts), 1);

    const notifications = await pool.query(
      'SELECT notification_kind, payload, status FROM product_engine_result_notifications WHERE bot_id = $1',
      [botId]
    );
    assert.equal(notifications.rowCount, 1);
    assert.equal(notifications.rows[0].notification_kind, 'execution_result');
    assert.equal(notifications.rows[0].status, 'pending');
    assert.match(notifications.rows[0].payload.message, /Acceptance game product/);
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
      await pool.query('DELETE FROM store_products WHERE project_id = $1 AND product_code = $2', [projectId, 'ci_product_' + suffix]);
      await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    }
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
  }
});
