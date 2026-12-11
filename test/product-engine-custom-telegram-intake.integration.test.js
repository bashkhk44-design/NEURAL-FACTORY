'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('Telegram custom requirements intake persists a validated request through the PostgreSQL engine outbox', {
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

  const suffix = Date.now().toString(36) + Math.floor(Math.random() * 100000).toString(36);
  const ownerTelegramUserId = String(760000000000 + Math.floor(Math.random() * 30000000000));
  let clientId, projectId, botId;
  const replies = [];
  const bot = new Bot('123456:TEST_ONLY_CUSTOM_ACCEPTANCE_TOKEN', {
    botInfo: { id: 123456, is_bot: true, first_name: 'Custom Acceptance Bot', username: 'custom_acceptance_test_bot' }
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
      [ownerTelegramUserId, 'Custom Telegram acceptance']);
    clientId = client.rows[0].id;
    const project = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'custom', 'collecting_requirements') RETURNING id",
      [clientId, 'Custom Telegram acceptance ' + suffix]);
    projectId = project.rows[0].id;
    const telegramBot = await pool.query(
      'INSERT INTO telegram_bots (name, username, client_id, project_id) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Custom Telegram acceptance ' + suffix, 'ci_custom_acceptance_' + suffix, clientId, projectId]);
    botId = telegramBot.rows[0].id;

    // The test-only accepted-engine fixture bypasses production capability/profile lookup.
    // Telegram conversation state, custom workflow dispatch, PostgreSQL records and outbox are real.
    const acceptedEngines = listProductEngines().map(engine => engine.productKey === 'custom'
      ? { ...engine, implementationStatus: 'implemented',
          acceptanceEvidence: ['test.custom.telegram-postgres-intake'], unresolvedIntegrations: [] }
      : engine);
    const verifiedPool = {
      query: async (sql, params) => {
        if (String(sql).includes('JOIN LATERAL (')) {
          const snapshot = { schemaVersion: 1, projectId: String(projectId), specVersion: 1,
            profileVersion: 1, product: { key: 'custom', version: 1 }, capabilities: [{ key: 'submit_requirements', version: 1 }] };
          return { rowCount: 1, rows: [{
            project_id: String(projectId), client_id: String(clientId),
            telegram_user_id: ownerTelegramUserId, spec_version: 1,
            capability_profile_id: '1', profile_version: 1, product_key: 'custom',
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
    const readiness = service.engineReadiness.find(item => item.productKey === 'custom');
    assert.equal(readiness.ready, true);
    assert.equal(readiness.adapterReadiness.ready, true);

    const conversationRepository = createProductEngineConversationRepository({ pool: verifiedPool });
    const outboxTransitionDiagnostics = [];
    const originalTransitionFromUpdate = conversationRepository.transitionFromUpdate.bind(conversationRepository);
    // Use a plain wrapper object: the repository is frozen, so Proxy cannot
    // legally substitute its non-configurable transitionFromUpdate method.
    const diagnosticRepository = {
      ...conversationRepository,
      transitionFromUpdate: async input => {
        const result = await originalTransitionFromUpdate(input);
        if (input.status === 'completed') outboxTransitionDiagnostics.push({
          hasEvent: Boolean(input.outboxEvent), eventType: input.outboxEvent?.type || null,
          sessionId: String(input.sessionId), resultOutboxId: result.outboxId == null ? null : String(result.outboxId),
          resultStatus: result.session?.status || null, duplicate: result.duplicate === true,
          conflict: result.conflict || null
        });
        return result;
      }
    };
    const conversations = createProductEngineConversationController({ repository: diagnosticRepository });
    registerCustomerBotHandlers(bot, {
      id: Number(botId), project_id: Number(projectId), client_id: Number(clientId),
      name: 'Custom Telegram acceptance'
    }, {
      productEngineTelegramRuntime: { conversations, conversationRepository: diagnosticRepository, service },
      resolveCustomerEngine: productKey => productKey === 'custom'
        ? acceptedEngines.find(engine => engine.productKey === 'custom') : getProductEngine(productKey)
    });

    await bot.handleUpdate(update(937000001, '/engine custom submit_requirements'));
    assert.equal(replies.at(-1), 'أرسل قيمة الحقل: title');
    await bot.handleUpdate(update(937000002, 'Acceptance custom project ' + suffix));
    assert.equal(replies.at(-1), 'أرسل قيمة الحقل: productType');
    await bot.handleUpdate(update(937000003, 'Telegram customer bot'));
    assert.equal(replies.at(-1), 'أرسل قيمة الحقل: audience');
    await bot.handleUpdate(update(937000004, 'Small businesses and their customers'));
    assert.equal(replies.at(-1), 'أرسل قيمة الحقل: features');
    await bot.handleUpdate(update(937000005, 'Collect customer requests\nSend status notifications'));
    assert.equal(replies.at(-1), 'أرسل قيمة الحقل: constraints');
    await bot.handleUpdate(update(937000006, 'Use free options only'));
    assert.equal(replies.at(-1), 'أرسل قيمة الحقل: references');
    await bot.handleUpdate(update(937000007, 'https://example.com/brief\nhttps://example.org/spec'));
    assert.equal(replies.at(-1), 'تم تسجيل طلبك في طابور التنفيذ.');

    const scope = { botId: String(botId), projectId: String(projectId),
      clientId: String(clientId), telegramUserId: ownerTelegramUserId };
    const session = await conversationRepository.getSession(scope);
    assert.equal(session.status, 'completed');
    assert.deepEqual(session.state.answers, {
      title: 'Acceptance custom project ' + suffix,
      productType: 'Telegram customer bot',
      audience: 'Small businesses and their customers',
      features: ['Collect customer requests', 'Send status notifications'],
      constraints: 'Use free options only',
      references: ['https://example.com/brief', 'https://example.org/spec']
    });

    const queuedOutbox = await pool.query(
      `SELECT id, session_id, bot_id, project_id, client_id, telegram_user_id,
              status, attempts, max_attempts, available_at <= NOW() AS available
       FROM product_engine_conversation_outbox
       WHERE session_id = $1`,
      [session.id]);
    const outboxDiagnostics = JSON.stringify({
      scope, session: { id: session.id, bot_id: session.bot_id, project_id: session.project_id,
        client_id: session.client_id, telegram_user_id: session.telegram_user_id, status: session.status },
      transitions: outboxTransitionDiagnostics, rows: queuedOutbox.rows
    });
    assert.equal(queuedOutbox.rowCount, 1,
      'completed Telegram intake must persist exactly one transactional outbox event; diagnostics=' + outboxDiagnostics);
    assert.equal(String(queuedOutbox.rows[0].bot_id), String(botId), 'outbox bot scope must match the verified bot; ' + outboxDiagnostics);
    assert.equal(String(queuedOutbox.rows[0].project_id), String(projectId), 'outbox project scope must match the verified project; ' + outboxDiagnostics);
    assert.equal(String(queuedOutbox.rows[0].client_id), String(clientId), 'outbox client scope must match the verified tenant; ' + outboxDiagnostics);
    assert.equal(String(queuedOutbox.rows[0].telegram_user_id), ownerTelegramUserId, 'outbox Telegram scope must match the customer; ' + outboxDiagnostics);
    assert.equal(queuedOutbox.rows[0].status, 'pending',
      'newly completed Telegram intake outbox event must remain pending');
    assert.equal(queuedOutbox.rows[0].available, true,
      'newly completed Telegram intake outbox event must be immediately claimable');

    const outboxErrors = [];
    const dispatchErrorDiagnostics = [];
    const dispatch = createConversationOutboxDispatch(service);
    const diagnosticDispatch = async input => {
      try {
        return await dispatch(input);
      } catch (error) {
        // Capture allowlisted error metadata only. Never log messages, SQL, parameters,
        // payloads, stack traces, PostgreSQL detail/hint, or customer identifiers.
        const chain = [];
        let current = error;
        for (let depth = 0; current && depth < 4; depth += 1, current = current.cause) {
          const item = {};
          if (typeof current.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(current.name)) {
            item.name = current.name;
          }
          // Map only exact, fixed application errors to safe diagnostic codes.
          // Never emit arbitrary error.message text, which may contain user or SQL data.
          const safeMessages = new Map([
            ['Engine payload must be a plain JSON object.', 'INVALID_ENGINE_PAYLOAD'],
            ['Engine payload must be JSON serializable.', 'INVALID_ENGINE_PAYLOAD'],
            ['Engine payload exceeds the 32 KiB limit.', 'ENGINE_PAYLOAD_TOO_LARGE'],
            ['Unknown product engine.', 'UNKNOWN_PRODUCT_ENGINE'],
            ['Product engine is not enabled for runtime execution.', 'PRODUCT_ENGINE_NOT_READY'],
            ['Customer action is not declared by this product engine.', 'CUSTOMER_ACTION_NOT_DECLARED'],
            ['No runtime handler is registered for this product engine.', 'RUNTIME_HANDLER_MISSING'],
            ['Project ownership, approved specification, approved product profile, or bot binding could not be verified.', 'PROJECT_OR_APPROVAL_BINDING_NOT_VERIFIED'],
            ['Approved product profile snapshot failed integrity or binding verification.', 'APPROVED_PROFILE_INTEGRITY_FAILED'],
            ['Do not submit secrets or credentials in custom project requirements.', 'CUSTOM_REQUIREMENTS_SECRET_REJECTED'],
            ['Custom project requirements must be a plain object.', 'CUSTOM_REQUIREMENTS_INVALID'],
            ['Custom project payload must be an object.', 'CUSTOM_PAYLOAD_INVALID'],
            ['Idempotency key is invalid.', 'IDEMPOTENCY_KEY_INVALID'],
            ['Idempotent record could not be recovered.', 'IDEMPOTENT_RECORD_RECOVERY_FAILED'],
            ['Idempotency key was already used by a different Telegram bot.', 'IDEMPOTENCY_BOT_CONFLICT'],
            ['Idempotency key was already used for a different request.', 'IDEMPOTENCY_PAYLOAD_CONFLICT'],
            ['Project ownership could not be verified for this record.', 'RECORD_PROJECT_OWNERSHIP_NOT_VERIFIED']
          ]);
          if (typeof current.message === 'string' && safeMessages.has(current.message)) {
            item.messageCode = safeMessages.get(current.message);
          } else {
            item.messageCode = 'UNCLASSIFIED';
          }
          if (typeof current.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(current.code)) {
            item.code = current.code;
          }
          for (const key of ['constraint', 'table', 'column', 'schema', 'routine']) {
            const value = current[key];
            if (typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_$.-]{0,127}$/.test(value)) {
              item[key] = value;
            }
          }
          if (typeof current.severity === 'string' &&
              ['ERROR', 'FATAL', 'PANIC', 'WARNING'].includes(current.severity)) {
            item.severity = current.severity;
          }
          chain.push(item);
        }
        dispatchErrorDiagnostics.push({ stage: 'service.dispatch', chain });
        throw error;
      }
    };
    const worker = createProductEngineConversationOutboxWorker({
      repository: diagnosticRepository, dispatch: diagnosticDispatch,
      workerId: 'custom-telegram-intake', batchSize: 5, leaseSeconds: 10,
      heartbeatIntervalMs: 1000, formatResultNotification: formatProductEngineResultNotification,
      logger: { error(message) { outboxErrors.push(String(message)); } }
    });
    const batch = await worker.processBatch();
    assert.equal(batch.claimed, 1);
    assert.equal(batch.delivered, 1,
      'custom intake outbox dispatch must deliver; batch=' + JSON.stringify(batch) +
      '; errors=' + outboxErrors.join(' | ') +
      '; safeDispatchDiagnostics=' + JSON.stringify(dispatchErrorDiagnostics));
    assert.equal(batch.retried, 0);

    const requests = await pool.query(
      "SELECT id, status, payload FROM product_engine_records WHERE project_id = $1 AND client_id = $2 AND product_key = 'custom' AND record_type = 'custom_project_request'",
      [projectId, clientId]);
    assert.equal(requests.rowCount, 1);
    assert.equal(requests.rows[0].status, 'collecting_requirements');
    assert.equal(requests.rows[0].payload.title, 'Acceptance custom project ' + suffix);
    assert.deepEqual(requests.rows[0].payload.features, [
      'Collect customer requests', 'Send status notifications'
    ]);
    assert.deepEqual(requests.rows[0].payload.references, [
      'https://example.com/brief', 'https://example.org/spec'
    ]);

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
    assert.match(notifications.rows[0].payload.message, /جارٍ جمع المتطلبات/);
  } finally {
    if (botId) {
      await pool.query('DELETE FROM product_engine_result_notifications WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_outbox WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_update_receipts WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_sessions WHERE bot_id = $1', [botId]);
      // Product engine records reference the bot; remove dependent records before the bot.
      await pool.query('DELETE FROM product_engine_records WHERE project_id = $1', [projectId]);
      await pool.query('DELETE FROM telegram_bots WHERE id = $1', [botId]);
    }
    if (projectId) {
      await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    }
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
  }
});
