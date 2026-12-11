'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('Telegram top-up catalog intake dispatches through the real PostgreSQL engine service and persists its result notification', {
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
  const bot = new Bot('123456:TEST_ONLY_SUPPORT_ACCEPTANCE_TOKEN', {
    botInfo: {
      id: 123456,
      is_bot: true,
      first_name: 'Topups Acceptance Bot',
      username: 'topups_acceptance_test_bot'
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
      [ownerTelegramUserId, 'Topups Telegram acceptance']
    );
    clientId = client.rows[0].id;

    const project = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'topups', 'spec_approved') RETURNING id",
      [clientId, 'Topups Telegram acceptance ' + suffix]
    );
    projectId = project.rows[0].id;

    const telegramBot = await pool.query(
      'INSERT INTO telegram_bots (name, username, client_id, project_id) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Topups Telegram acceptance ' + suffix, 'ci_topups_acceptance_' + suffix, clientId, projectId]
    );
    botId = telegramBot.rows[0].id;

    // This test-only readiness fixture opens one engine behind the normal
    // runtime gate. The tenant/profile lookup is stubbed; all downstream
    // Telegram, service, workflow, records, outbox, and notification paths are real.
    const acceptedEngines = listProductEngines().map(engine => engine.productKey === 'topups'
      ? {
          ...engine,
          implementationStatus: 'implemented',
          acceptanceEvidence: ['test.topups.telegram-postgres-acceptance'],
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
            product: { key: 'topups', version: 1 },
            capabilities: [{ key: 'browse_offers', version: 1 }]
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
              product_key: 'topups',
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
    const topupsReadiness = service.engineReadiness.find(item => item.productKey === 'topups');
    assert.equal(topupsReadiness.ready, true);
    assert.equal(topupsReadiness.adapterReadiness.ready, true);

    const conversationRepository = createProductEngineConversationRepository({ pool: verifiedPool });
    const conversations = createProductEngineConversationController({
      repository: conversationRepository
    });
    registerCustomerBotHandlers(bot, {
      id: Number(botId),
      project_id: Number(projectId),
      client_id: Number(clientId),
      name: 'Topups Telegram acceptance'
    }, {
      productEngineTelegramRuntime: { conversations, conversationRepository, service },
      resolveCustomerEngine: productKey => productKey === 'topups'
        ? acceptedEngines.find(engine => engine.productKey === 'topups')
        : getProductEngine(productKey)
    });

    await service.topupsCatalog.createOffer({
      context: {
        tenant: { clientId: String(clientId), telegramUserId: ownerTelegramUserId },
        actor: { telegramUserId: ownerTelegramUserId },
        project: { id: String(projectId) }
      },
      offerId: 'ci_offer_' + suffix,
      title: 'Acceptance game credit',
      description: 'Disposable PostgreSQL Telegram acceptance offer',
      amountMinor: 1250,
      currency: 'USD'
    });

    await bot.handleUpdate(update(931000001, '/engine topups browse_offers'));
    assert.equal(replies.at(-1), 'ما الذي تبحث عنه؟');
    await bot.handleUpdate(update(931000002, 'game'));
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
      workerId: 'topups-telegram-acceptance',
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

    const persisted = await pool.query(
      `SELECT offer_code, title, amount_minor, currency
       FROM topup_offers
       WHERE project_id = $1 AND client_id = $2 AND offer_code = $3`,
      [projectId, clientId, 'ci_offer_' + suffix]
    );
    assert.equal(persisted.rowCount, 1, 'the tenant-scoped top-up offer must be persisted');
    assert.equal(persisted.rows[0].title, 'Acceptance game credit');
    assert.equal(Number(persisted.rows[0].amount_minor), 1250);
    assert.equal(persisted.rows[0].currency, 'USD');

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
    assert.match(notifications.rows[0].payload.message, /تم تسجيل طلبك، لكن لم نتأكد بعد من نتيجته النهائية/);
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
      await pool.query('DELETE FROM topup_offers WHERE project_id = $1', [projectId]);
      await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    }
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
  }
});
