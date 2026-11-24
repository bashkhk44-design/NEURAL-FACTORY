'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('real Telegram customer messages persist a PostgreSQL conversation and enqueue a fail-closed engine dispatch', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { Bot } = require('grammy');
  const { createProductEngineTelegramRuntime } = require('../product-engine-telegram-runtime');
  const { registerCustomerBotHandlers } = require('../customer-bot');

  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const ownerTelegramUserId = String(700000000000 + Math.floor(Math.random() * 90000000000));
  let clientId;
  let projectId;
  let botId;

  const replies = [];
  const bot = new Bot('123456:TEST_ONLY_CONVERSATION_TOKEN', {
    botInfo: {
      id: 123456,
      is_bot: true,
      first_name: 'Conversation Integration Bot',
      username: 'conversation_integration_test_bot'
    }
  });
  bot.api.config.use(async (_previous, method, payload) => {
    if (method !== 'sendMessage') {
      throw new Error('Unexpected Telegram API method in offline integration test: ' + method);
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

  function textUpdate(updateId, text) {
    return {
      update_id: updateId,
      message: {
        message_id: updateId,
        date: 1,
        from: { id: Number(ownerTelegramUserId), is_bot: false, first_name: 'Integration' },
        chat: { id: Number(ownerTelegramUserId), type: 'private' },
        text
      }
    };
  }

  try {
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [ownerTelegramUserId, 'Telegram conversation outbox integration']
    );
    clientId = client.rows[0].id;

    const project = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'store', 'spec_approved') RETURNING id",
      [clientId, 'Telegram conversation outbox integration ' + suffix]
    );
    projectId = project.rows[0].id;

    const telegramBot = await pool.query(
      'INSERT INTO telegram_bots (name, username, client_id, project_id) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Telegram conversation outbox integration ' + suffix, 'ci_conversation_outbox_' + suffix, clientId, projectId]
    );
    botId = telegramBot.rows[0].id;

    const runtime = createProductEngineTelegramRuntime({
      pool,
      adminId: ownerTelegramUserId
    });
    assert.equal(runtime.service.engineReadiness.length, 9);
    assert.ok(runtime.service.engineReadiness.every(engine =>
      engine.implementationStatus === 'contract_only' && engine.ready === false
    ));

    registerCustomerBotHandlers(bot, {
      id: Number(botId),
      project_id: Number(projectId),
      client_id: Number(clientId),
      name: 'Telegram conversation outbox integration'
    }, { productEngineTelegramRuntime: runtime });

    const scope = {
      botId: String(botId),
      projectId: String(projectId),
      clientId: String(clientId),
      telegramUserId: ownerTelegramUserId
    };

    // Start at the controller boundary: the customer /engine command is
    // independently tested to reject all contract-only engines before intake.
    // This isolates the durable answer/update/outbox path without bypassing
    // the service readiness gate used by the real dispatch worker.
    const started = await runtime.conversations.start({
      scope,
      productKey: 'media',
      action: 'search_catalog',
      updateId: '920000001',
      updatePayload: textUpdate(920000001, '/engine media search_catalog')
    });
    assert.equal(started.prompt.type, 'question');
    assert.equal(started.prompt.field, 'query');

    await bot.handleUpdate(textUpdate(920000002, 'film'));
    assert.equal(replies.at(-1), 'ما الدولة أو المنطقة المطلوبة؟');

    const afterFirstAnswer = await runtime.conversationRepository.getSession(scope);
    assert.equal(afterFirstAnswer.state.answers.query, 'film');
    assert.equal(afterFirstAnswer.step_key, 'territory');
    assert.equal(afterFirstAnswer.status, 'active');

    await bot.handleUpdate(textUpdate(920000003, 'TR'));
    assert.equal(replies.at(-1), 'تم تسجيل طلبك في طابور التنفيذ.');

    const completed = await runtime.conversationRepository.getSession(scope);
    assert.equal(completed.status, 'completed');
    assert.deepEqual(completed.state.answers, { query: 'film', territory: 'TR' });

    const receipts = await pool.query(
      'SELECT update_id, state FROM product_engine_update_receipts WHERE bot_id = $1 ORDER BY update_id',
      [botId]
    );
    assert.deepEqual(receipts.rows.map(row => String(row.update_id)), [
      '920000001', '920000002', '920000003'
    ]);
    assert.ok(receipts.rows.every(row => row.state === 'processed'));

    const queued = await pool.query(
      'SELECT id, event_type, payload, status, attempts FROM product_engine_conversation_outbox WHERE bot_id = $1',
      [botId]
    );
    assert.equal(queued.rowCount, 1);
    assert.equal(queued.rows[0].event_type, 'product_engine.dispatch');
    assert.equal(queued.rows[0].payload.productKey, 'media');
    assert.equal(queued.rows[0].payload.action, 'search_catalog');
    assert.deepEqual(queued.rows[0].payload.payload, { query: 'film', territory: 'TR' });
    assert.equal(queued.rows[0].status, 'pending');

    // Exercise the real outbox worker and real service. Since every engine is
    // still contract_only, dispatch must fail closed and remain retryable.
    const worker = runtime.createConversationOutboxWorker({
      workerId: 'telegram-conversation-ci',
      batchSize: 5,
      leaseSeconds: 10,
      heartbeatIntervalMs: 1000,
      retryBaseSeconds: 5,
      retryMaxSeconds: 30,
      logger: { error() {} }
    });
    const processed = await worker.processBatch();
    assert.equal(processed.claimed, 1);
    assert.equal(processed.delivered, 0);
    assert.equal(processed.retried, 1);
    assert.equal(processed.leaseLost, 0);

    const retried = await pool.query(
      'SELECT status, attempts, last_error FROM product_engine_conversation_outbox WHERE id = $1',
      [queued.rows[0].id]
    );
    assert.equal(retried.rowCount, 1);
    assert.equal(retried.rows[0].status, 'pending');
    assert.equal(Number(retried.rows[0].attempts), 1);
    assert.match(retried.rows[0].last_error, /not enabled for runtime execution/);

    const notifications = await pool.query(
      'SELECT id FROM product_engine_result_notifications WHERE bot_id = $1',
      [botId]
    );
    assert.equal(notifications.rowCount, 0);
  } finally {
    if (botId) {
      await pool.query('DELETE FROM product_engine_result_notifications WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_outbox WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_update_receipts WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_sessions WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM telegram_bots WHERE id = $1', [botId]);
    }
    if (projectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
  }
});
