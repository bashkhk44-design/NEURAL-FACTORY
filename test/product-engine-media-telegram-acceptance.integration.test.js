'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('Telegram media catalog search enforces approved rights and persists the PostgreSQL outbox result', {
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
  const { createConversationServerValueResolver } = require('../customer-bot-worker');
  const { stableJson, sha256 } = require('../product-engine-runtime');

  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const ownerTelegramUserId = String(730000000000 + Math.floor(Math.random() * 60000000000));
  let clientId, projectId, botId;
  const replies = [];
  const bot = new Bot('123456:TEST_ONLY_MEDIA_ACCEPTANCE_TOKEN', {
    botInfo: { id: 123456, is_bot: true, first_name: 'Media Acceptance Bot', username: 'media_acceptance_test_bot' }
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
      [ownerTelegramUserId, 'Media Telegram acceptance']);
    clientId = client.rows[0].id;
    const project = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'media', 'spec_approved') RETURNING id",
      [clientId, 'Media Telegram acceptance ' + suffix]);
    projectId = project.rows[0].id;
    const telegramBot = await pool.query(
      'INSERT INTO telegram_bots (name, username, client_id, project_id) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Media Telegram acceptance ' + suffix, 'ci_media_acceptance_' + suffix, clientId, projectId]);
    botId = telegramBot.rows[0].id;

    // The accepted-engine fixture bypasses only production capability/profile lookup.
    // Media rights, catalog queries, Telegram handlers, dispatch, records and outbox stay real.
    const acceptedEngines = listProductEngines().map(engine => engine.productKey === 'media'
      ? { ...engine, implementationStatus: 'implemented',
          acceptanceEvidence: ['test.media.telegram-postgres-acceptance'], unresolvedIntegrations: [] }
      : engine);
    const verifiedPool = {
      query: async (sql, params) => {
        if (String(sql).includes('JOIN LATERAL (')) {
          const snapshot = { schemaVersion: 1, projectId: String(projectId), specVersion: 1,
            profileVersion: 1, product: { key: 'media', version: 1 }, capabilities: [
              { key: 'search_catalog', version: 1 },
              { key: 'view_details', version: 1 },
              { key: 'request_access', version: 1 },
              { key: 'request_provider_options', version: 1 },
              { key: 'approve_provider_option', version: 1 }
            ] };
          return { rowCount: 1, rows: [{
            project_id: String(projectId), client_id: String(clientId),
            telegram_user_id: ownerTelegramUserId, spec_version: 1,
            capability_profile_id: '1', profile_version: 1, product_key: 'media',
            product_version: 1, snapshot, snapshot_sha256: sha256(stableJson(snapshot))
          }]};
        }
        return pool.query(sql, params);
      },
      connect: (...args) => pool.connect(...args)
    };
    let providerBindCalls = 0;
    const service = createProductEngineService({
      pool: verifiedPool, engines: acceptedEngines,
      adapters: {
        mediaProviders: {
          async discoverOptions() {
            return [{
              optionId: 'ci-provider-option',
              providerId: 'ci-provider',
              providerName: 'CI provider',
              capability: 'subtitle delivery',
              amountMinor: 375,
              currency: 'USD',
              priceUnit: 'per-title',
              expiresAt: new Date(Date.now() + 3600000).toISOString(),
              limitations: ['CI fixture only']
            }];
          },
          async bind() { providerBindCalls++; throw new Error('Provider binding must not run in customer consent flow.'); }
        }
      },
      authorizeOwner: async input => input.actorTelegramUserId === ownerTelegramUserId
    });
    const readiness = service.engineReadiness.find(item => item.productKey === 'media');
    assert.equal(readiness.ready, true);
    assert.equal(readiness.adapterReadiness.ready, true);

    const context = {
      tenant: { clientId: String(clientId), telegramUserId: ownerTelegramUserId },
      actor: { telegramUserId: ownerTelegramUserId },
      project: { id: String(projectId) }
    };
    const sourceId = 'ci-source-' + suffix;
    const itemId = 'ci-asset-' + suffix;
    const now = Date.now();
    await service.mediaCatalog.createSource({
      context, sourceId, name: 'Acceptance licensed source',
      rightsBasis: 'licensed', rightsReference: 'license-' + suffix,
      allowedTerritories: ['TR'],
      validFrom: new Date(now - 60000).toISOString(),
      validUntil: new Date(now + 86400000).toISOString()
    });
    await service.mediaCatalog.approveSource({ context, sourceId });
    await service.mediaCatalog.createAsset({
      context, itemId, sourceId, title: 'Authorized acceptance film',
      kind: 'movie', summary: 'Licensed test fixture', accessType: 'free',
      accessUrl: 'https://media.example.test/access/' + suffix,
      expiresAt: new Date(now + 3600000).toISOString()
    });

    const conversationRepository = createProductEngineConversationRepository({ pool: verifiedPool });
    const conversations = createProductEngineConversationController({
      repository: conversationRepository,
      resolveServerValues: createConversationServerValueResolver({ pool: verifiedPool })
    });
    registerCustomerBotHandlers(bot, {
      id: Number(botId), project_id: Number(projectId), client_id: Number(clientId),
      name: 'Media Telegram acceptance'
    }, {
      productEngineTelegramRuntime: { conversations, conversationRepository, service },
      resolveCustomerEngine: productKey => productKey === 'media'
        ? acceptedEngines.find(engine => engine.productKey === 'media') : getProductEngine(productKey)
    });

    await bot.handleUpdate(update(935000001, '/engine media search_catalog'));
    assert.equal(replies.at(-1), 'ما الذي تبحث عنه؟');
    await bot.handleUpdate(update(935000002, 'acceptance film'));
    assert.equal(replies.at(-1), 'ما الدولة أو المنطقة المطلوبة؟');
    await bot.handleUpdate(update(935000003, 'TR'));
    assert.equal(replies.at(-1), 'تم تسجيل طلبك في طابور التنفيذ.');

    const scope = { botId: String(botId), projectId: String(projectId),
      clientId: String(clientId), telegramUserId: ownerTelegramUserId };
    const session = await conversationRepository.getSession(scope);
    assert.equal(session.status, 'completed');
    assert.deepEqual(session.state.answers, { query: 'acceptance film', territory: 'TR' });

    const worker = createProductEngineConversationOutboxWorker({
      repository: conversationRepository, dispatch: createConversationOutboxDispatch(service),
      workerId: 'media-telegram-acceptance', batchSize: 5, leaseSeconds: 10,
      heartbeatIntervalMs: 1000, formatResultNotification: formatProductEngineResultNotification,
      logger: { error() {} }
    });
    const searchBatch = await worker.processBatch();
    assert.equal(searchBatch.claimed, 1);
    assert.equal(searchBatch.delivered, 1);
    assert.equal(searchBatch.retried, 0);

    await bot.handleUpdate(update(935000004, '/media-details ' + itemId));
    assert.equal(replies.at(-1), 'ما الدولة أو المنطقة المطلوبة؟');
    await bot.handleUpdate(update(935000005, 'TR'));
    assert.equal(replies.at(-1), 'تم تسجيل طلبك في طابور التنفيذ.');
    const detailsSession = await conversationRepository.getSession(scope);
    assert.equal(detailsSession.status, 'completed');
    assert.equal(detailsSession.state.action, 'view_details');
    assert.equal(detailsSession.state.serverValues.itemId, itemId);
    const detailsBatch = await worker.processBatch();
    assert.equal(detailsBatch.claimed, 1);
    assert.equal(detailsBatch.delivered, 1);
    assert.equal(detailsBatch.retried, 0);

    await bot.handleUpdate(update(935000006, '/media-access ' + itemId));
    assert.equal(replies.at(-1), 'ما الدولة أو المنطقة المطلوبة؟');
    await bot.handleUpdate(update(935000007, 'TR'));
    assert.match(replies.at(-1), /أرسل «تأكيد» للموافقة/);
    await bot.handleUpdate(update(935000008, 'تأكيد'));
    assert.equal(replies.at(-1), 'تم تسجيل طلبك في طابور التنفيذ.');

    const accessSession = await conversationRepository.getSession(scope);
    assert.equal(accessSession.status, 'completed');
    assert.equal(accessSession.state.action, 'request_access');
    assert.equal(accessSession.state.serverValues.itemId, itemId);
    assert.equal(accessSession.state.serverValues.sourceId, sourceId);

    const accessBatch = await worker.processBatch();
    assert.equal(accessBatch.claimed, 1);
    assert.equal(accessBatch.delivered, 1);
    assert.equal(accessBatch.retried, 0);

    await bot.handleUpdate(update(935000009, '/engine media request_provider_options'));
    assert.equal(replies.at(-1), 'أرسل قيمة الحقل: capability');
    await bot.handleUpdate(update(935000010, 'subtitle delivery'));
    assert.equal(replies.at(-1), 'ما الدولة أو المنطقة المطلوبة؟');
    await bot.handleUpdate(update(935000011, 'TR'));
    assert.equal(replies.at(-1), 'أرسل قيمة الحقل: requirements');
    await bot.handleUpdate(update(935000012, 'Turkish subtitles'));
    assert.equal(replies.at(-1), 'تم تسجيل طلبك في طابور التنفيذ.');
    const providerRequestSession = await conversationRepository.getSession(scope);
    assert.equal(providerRequestSession.status, 'completed');
    assert.equal(providerRequestSession.state.action, 'request_provider_options');
    const providerRequestBatch = await worker.processBatch();
    assert.equal(providerRequestBatch.claimed, 1);
    assert.equal(providerRequestBatch.delivered, 1);
    assert.equal(providerRequestBatch.retried, 0);
    const providerRequestNotifications = await pool.query(
      'SELECT payload FROM product_engine_result_notifications WHERE bot_id = $1',
      [botId]);
    const providerRequestMessage = providerRequestNotifications.rows
      .map(row => row.payload.message)
      .find(message => /375 USD/.test(message));
    assert.ok(providerRequestMessage, 'provider options must be persisted as a result notification');
    assert.match(providerRequestMessage, /لا يتم الربط تلقائياً/);
    const providerRequestId = providerRequestMessage.match(/رقم الطلب: (\d+)/)?.[1];
    assert.ok(providerRequestId, 'provider options notification must include the persisted request ID');

    await bot.handleUpdate(update(935000013, '/engine media approve_provider_option'));
    assert.equal(replies.at(-1), 'أرسل قيمة الحقل: requestId');
    await bot.handleUpdate(update(935000014, providerRequestId));
    assert.equal(replies.at(-1), 'أرسل قيمة الحقل: optionId');
    await bot.handleUpdate(update(935000015, 'ci-provider-option'));
    assert.match(replies.at(-1), /هل تؤكد تنفيذ هذا الإجراء/);
    await bot.handleUpdate(update(935000016, 'تأكيد'));
    assert.equal(replies.at(-1), 'تم تسجيل طلبك في طابور التنفيذ.');
    const providerApprovalSession = await conversationRepository.getSession(scope);
    assert.equal(providerApprovalSession.status, 'completed');
    assert.equal(providerApprovalSession.state.action, 'approve_provider_option');
    const providerApprovalBatch = await worker.processBatch();
    assert.equal(providerApprovalBatch.claimed, 1);
    assert.equal(providerApprovalBatch.delivered, 1);
    assert.equal(providerApprovalBatch.retried, 0);
    const providerApprovalNotifications = await pool.query(
      'SELECT payload FROM product_engine_result_notifications WHERE bot_id = $1',
      [botId]);
    assert.ok(providerApprovalNotifications.rows.some(row =>
      /لم يتم ربط حساب أو تفعيل مزود/.test(row.payload.message)),
    'customer approval result must be persisted without connecting the provider');
    assert.equal(providerBindCalls, 0);

    const providerRecord = await pool.query(
      "SELECT status, result FROM product_engine_records WHERE id = $1 AND project_id = $2 AND record_type = 'media_provider_request'",
      [providerRequestId, projectId]);
    assert.equal(providerRecord.rowCount, 1);
    assert.equal(providerRecord.rows[0].status, 'customer_approved');
    assert.equal(providerRecord.rows[0].result.providerBindingCreated, false);

    const records = await pool.query(
      "SELECT COUNT(*)::int AS count FROM product_engine_records WHERE project_id = $1 AND product_key = 'media' AND record_type = 'media_access' AND status = 'authorized'",
      [projectId]);
    assert.equal(records.rows[0].count, 1, 'confirmed media access must create one authorization record');
    const outbox = await pool.query(
      'SELECT status, attempts FROM product_engine_conversation_outbox WHERE bot_id = $1', [botId]);
    assert.equal(outbox.rowCount, 5);
    assert.ok(outbox.rows.every(row => row.status === 'delivered'));
    assert.ok(outbox.rows.every(row => Number(row.attempts) === 1));
    const notifications = await pool.query(
      'SELECT notification_kind, payload, status FROM product_engine_result_notifications WHERE bot_id = $1', [botId]);
    assert.equal(notifications.rowCount, 5);
    assert.ok(notifications.rows.every(row => row.notification_kind === 'execution_result' && row.status === 'pending'));
    assert.ok(notifications.rows.some(row => /Authorized acceptance film/.test(row.payload.message)));
    assert.ok(notifications.rows.some(row => /تم التحقق من حقوق الوصول وإصدار رابط مؤقت/.test(row.payload.message)));
    assert.ok(notifications.rows.some(row => /تفاصيل العنصر: Authorized acceptance film/.test(row.payload.message)));
    assert.ok(notifications.rows.some(row => /رابط الوصول: https:\/\/media\.example\.test\/access\//.test(row.payload.message)));
  } finally {
    if (botId) {
      await pool.query('DELETE FROM product_engine_result_notifications WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_outbox WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_update_receipts WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_sessions WHERE bot_id = $1', [botId]);
      // Product-engine records intentionally RESTRICT deletion of their originating bot.
      // Remove this disposable project's records before deleting its bot fixture.
      await pool.query('DELETE FROM product_engine_records WHERE project_id = $1', [projectId]);
      await pool.query('DELETE FROM telegram_bots WHERE id = $1', [botId]);
    }
    if (projectId) {
      await pool.query('DELETE FROM media_assets WHERE project_id = $1', [projectId]);
      await pool.query('DELETE FROM media_sources WHERE project_id = $1', [projectId]);
      await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    }
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
  }
});
