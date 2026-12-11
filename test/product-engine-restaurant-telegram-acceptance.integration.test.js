'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('Telegram restaurant menu intake dispatches through the real PostgreSQL engine service and persists its result notification', {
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
  const bot = new Bot('123456:TEST_ONLY_RESTAURANT_ACCEPTANCE_TOKEN', {
    botInfo: {
      id: 123456,
      is_bot: true,
      first_name: 'Restaurant Acceptance Bot',
      username: 'restaurant_acceptance_test_bot'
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
      [ownerTelegramUserId, 'Restaurant Telegram acceptance']
    );
    clientId = client.rows[0].id;

    const project = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'restaurant', 'spec_approved') RETURNING id",
      [clientId, 'Restaurant Telegram acceptance ' + suffix]
    );
    projectId = project.rows[0].id;

    const telegramBot = await pool.query(
      'INSERT INTO telegram_bots (name, username, client_id, project_id) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Restaurant Telegram acceptance ' + suffix, 'ci_restaurant_acceptance_' + suffix, clientId, projectId]
    );
    botId = telegramBot.rows[0].id;

    // A test-only readiness fixture opens this engine behind the normal runtime
    // gate. Tenant/profile lookup is stubbed; menu storage, Telegram handlers,
    // workflow dispatch, outbox and notification persistence remain real.
    const acceptedEngines = listProductEngines().map(engine => engine.productKey === 'restaurant'
      ? {
          ...engine,
          implementationStatus: 'implemented',
          acceptanceEvidence: ['test.restaurant.telegram-postgres-acceptance'],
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
            product: { key: 'restaurant', version: 1 },
            capabilities: [{ key: 'browse_menu', version: 1 }]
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
              product_key: 'restaurant',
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
    const restaurantReadiness = service.engineReadiness.find(item => item.productKey === 'restaurant');
    assert.equal(restaurantReadiness.ready, true);
    assert.equal(restaurantReadiness.adapterReadiness.ready, true);

    const ownerContext = {
      tenant: { clientId: String(clientId), telegramUserId: ownerTelegramUserId },
      actor: { telegramUserId: ownerTelegramUserId },
      project: { id: String(projectId) }
    };
    await service.restaurantCatalog.createMenuItem({
      context: ownerContext,
      itemId: 'ci_pizza_' + suffix,
      title: 'Acceptance pizza',
      description: 'Disposable PostgreSQL Telegram acceptance menu item',
      category: 'pizza',
      priceMinor: 1850,
      currency: 'TRY',
      available: true
    });

    const conversationRepository = createProductEngineConversationRepository({ pool: verifiedPool });
    const conversations = createProductEngineConversationController({
      repository: conversationRepository
    });
    registerCustomerBotHandlers(bot, {
      id: Number(botId),
      project_id: Number(projectId),
      client_id: Number(clientId),
      name: 'Restaurant Telegram acceptance'
    }, {
      productEngineTelegramRuntime: { conversations, conversationRepository, service },
      resolveCustomerEngine: productKey => productKey === 'restaurant'
        ? acceptedEngines.find(engine => engine.productKey === 'restaurant')
        : getProductEngine(productKey)
    });

    await bot.handleUpdate(update(933000001, '/engine restaurant browse_menu'));
    assert.equal(replies.at(-1), 'ما الذي تبحث عنه؟');
    await bot.handleUpdate(update(933000002, 'pizza'));
    assert.equal(replies.at(-1), 'تم تسجيل طلبك في طابور التنفيذ.');

    const scope = {
      botId: String(botId),
      projectId: String(projectId),
      clientId: String(clientId),
      telegramUserId: ownerTelegramUserId
    };
    const session = await conversationRepository.getSession(scope);
    assert.equal(session.status, 'completed');
    assert.deepEqual(session.state.answers, { query: 'pizza' });

    const worker = createProductEngineConversationOutboxWorker({
      repository: conversationRepository,
      dispatch: createConversationOutboxDispatch(service),
      workerId: 'restaurant-telegram-acceptance',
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

    const menu = await pool.query(
      'SELECT item_code, title, price_minor, currency, available FROM restaurant_menu_items WHERE project_id = $1 AND item_code = $2',
      [projectId, 'ci_pizza_' + suffix]
    );
    assert.equal(menu.rowCount, 1);
    assert.equal(menu.rows[0].title, 'Acceptance pizza');
    assert.equal(Number(menu.rows[0].price_minor), 1850);
    assert.equal(menu.rows[0].currency, 'TRY');
    assert.equal(menu.rows[0].available, true);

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
    assert.match(notifications.rows[0].payload.message, /Acceptance pizza/);
  } finally {
    if (botId) {
      await pool.query('DELETE FROM product_engine_result_notifications WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_outbox WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_update_receipts WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_sessions WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM telegram_bots WHERE id = $1', [botId]);
    }
    if (projectId) {
      await pool.query('DELETE FROM restaurant_menu_items WHERE project_id = $1 AND item_code = $2', [projectId, 'ci_pizza_' + suffix]);
      await pool.query('DELETE FROM product_engine_records WHERE project_id = $1', [projectId]);
      await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    }
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
  }
});
