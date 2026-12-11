'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('Telegram support intake dispatches through the real PostgreSQL engine service and persists ticket, message, and result notification', {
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

  const suffix = 'CASE-' + String(Date.now()) + '-' + String(Math.floor(Math.random() * 100000));
  const ownerTelegramUserId = String(700000000000 + Math.floor(Math.random() * 90000000000));
  let clientId;
  let projectId;
  let botId;

  const replies = [];
  const bot = new Bot('123456:TEST_ONLY_SUPPORT_ACCEPTANCE_TOKEN', {
    botInfo: {
      id: 123456,
      is_bot: true,
      first_name: 'Support Acceptance Bot',
      username: 'support_acceptance_test_bot'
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
      [ownerTelegramUserId, 'Support Telegram acceptance']
    );
    clientId = client.rows[0].id;

    const project = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'support', 'spec_approved') RETURNING id",
      [clientId, 'Support Telegram acceptance ' + suffix]
    );
    projectId = project.rows[0].id;

    const telegramBot = await pool.query(
      'INSERT INTO telegram_bots (name, username, client_id, project_id) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Support Telegram acceptance ' + suffix, 'ci_support_acceptance_' + suffix, clientId, projectId]
    );
    botId = telegramBot.rows[0].id;

    // This test-only readiness fixture opens one engine behind the normal
    // runtime gate. The tenant/profile lookup is stubbed; all downstream
    // Telegram, service, workflow, records, outbox, and notification paths are real.
    const acceptedEngines = listProductEngines().map(engine => engine.productKey === 'support'
      ? {
          ...engine,
          implementationStatus: 'implemented',
          acceptanceEvidence: ['test.support.telegram-postgres-acceptance'],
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
            product: { key: 'support', version: 1 },
            capabilities: [{ key: 'open_ticket', version: 1 }]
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
              product_key: 'support',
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
      authorizeStaff: async () => true
    });
    const supportReadiness = service.engineReadiness.find(item => item.productKey === 'support');
    assert.equal(supportReadiness.ready, true);
    assert.equal(supportReadiness.adapterReadiness.ready, true);

    const conversationRepository = createProductEngineConversationRepository({ pool: verifiedPool });
    const conversations = createProductEngineConversationController({
      repository: conversationRepository
    });
    registerCustomerBotHandlers(bot, {
      id: Number(botId),
      project_id: Number(projectId),
      client_id: Number(clientId),
      name: 'Support Telegram acceptance'
    }, {
      productEngineTelegramRuntime: { conversations, conversationRepository, service },
      resolveCustomerEngine: productKey => productKey === 'support'
        ? acceptedEngines.find(engine => engine.productKey === 'support')
        : getProductEngine(productKey)
    });

    await bot.handleUpdate(update(930000001, '/engine support open_ticket'));
    assert.equal(replies.at(-1), 'أرسل قيمة الحقل: subject');
    await bot.handleUpdate(update(930000002, 'Acceptance ticket ' + suffix));
    assert.equal(replies.at(-1), 'أرسل قيمة الحقل: message');
    await bot.handleUpdate(update(930000003, 'Customer reports a reproducible issue'));
    assert.equal(replies.at(-1), 'أرسل قيمة الحقل: category');
    await bot.handleUpdate(update(930000004, 'technical'));
    assert.equal(replies.at(-1), 'تم تسجيل طلبك في طابور التنفيذ.');

    const scope = {
      botId: String(botId),
      projectId: String(projectId),
      clientId: String(clientId),
      telegramUserId: ownerTelegramUserId
    };
    const session = await conversationRepository.getSession(scope);
    assert.equal(session.status, 'completed');
    assert.deepEqual(session.state.answers, {
      subject: 'Acceptance ticket ' + suffix,
      message: 'Customer reports a reproducible issue',
      category: 'technical'
    });

    const worker = createProductEngineConversationOutboxWorker({
      repository: conversationRepository,
      dispatch: createConversationOutboxDispatch(service),
      workerId: 'support-telegram-acceptance',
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
      `SELECT id, record_type, status, payload, result
       FROM product_engine_records
       WHERE project_id = $1 AND client_id = $2 AND product_key = 'support'
       ORDER BY id`,
      [projectId, clientId]
    );
    const ticket = persisted.rows.find(row => row.record_type === 'support_ticket');
    const message = persisted.rows.find(row => row.record_type === 'support_message');
    assert.ok(ticket, 'support ticket must be persisted');
    assert.ok(message, 'initial support message must be persisted');
    assert.equal(ticket.status, 'open');
    assert.equal(ticket.payload.subject, 'Acceptance ticket ' + suffix);
    assert.equal(ticket.payload.category, 'technical');
    assert.equal(message.payload.body, 'Customer reports a reproducible issue');
    assert.equal(message.payload.senderType, 'customer');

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
    assert.match(notifications.rows[0].payload.message, /تم تسجيل طلبك|قيد المتابعة|مفتوح/);
  } finally {
    if (botId) {
      await pool.query('DELETE FROM product_engine_result_notifications WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_outbox WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_update_receipts WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_sessions WHERE bot_id = $1', [botId]);
    }
    if (projectId) {
      // Product-engine records are tenant-scoped to the bot; remove them
      // before deleting the bot because the identity FK is RESTRICT.
      await pool.query('DELETE FROM product_engine_records WHERE project_id = $1', [projectId]);
    }
    if (botId) {
      await pool.query('DELETE FROM telegram_bots WHERE id = $1', [botId]);
    }
    if (projectId) {
      await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    }
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
  }
});
