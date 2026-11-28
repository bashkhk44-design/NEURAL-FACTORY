'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createProductEngineConversationController } = require('../product-engine-conversation-controller');
const { createProductEngineConversationOutboxWorker } = require('../product-engine-conversation-outbox-worker');
const { createConversationOutboxDispatch } = require('../product-engine-telegram-runtime');
const { formatProductEngineResultNotification } = require('../product-engine-result-notification-format');
const { registerCustomerBotHandlers } = require('../customer-bot');

function createJourneyRepository(scope) {
  let session = null;
  const receipts = new Map();
  const outbox = [];
  const notifications = [];
  let outboxDelivered = false;

  function rememberUpdate(updateId, updatePayload) {
    const key = String(scope.botId) + ':' + String(updateId);
    const hash = JSON.stringify(updatePayload);
    if (receipts.has(key)) {
      if (receipts.get(key) !== hash) {
        throw new Error('Telegram update id was replayed with a different payload');
      }
      return false;
    }
    receipts.set(key, hash);
    return true;
  }

  return {
    notifications,
    async createSessionFromUpdate(input) {
      if (!rememberUpdate(input.updateId, input.updatePayload)) {
        return { created: false, duplicate: true, session, outboxId: null };
      }
      if (session) return { created: false, duplicate: false, session, outboxId: null };
      session = {
        id: '41',
        version: 1,
        status: input.status || 'active',
        state: structuredClone(input.state),
        flow_key: input.flowKey,
        step_key: input.stepKey,
        expires_at: input.expiresAt
      };
      if (input.outboxEvent) outbox.push(input.outboxEvent);
      return { created: true, duplicate: false, session, outboxId: input.outboxEvent ? '900' : null };
    },
    async getSession() {
      return session && structuredClone(session);
    },
    async transitionFromUpdate(input) {
      if (!rememberUpdate(input.updateId, input.updatePayload)) {
        return { duplicate: true, session: session && structuredClone(session) };
      }
      if (!session || Number(session.version) !== input.expectedVersion) {
        return { conflict: 'stale_version', currentVersion: session?.version };
      }
      session = {
        ...session,
        version: Number(session.version) + 1,
        status: input.status,
        state: structuredClone(input.state),
        flow_key: input.flowKey,
        step_key: input.stepKey,
        expires_at: input.expiresAt
      };
      if (input.outboxEvent) outbox.push(input.outboxEvent);
      return {
        duplicate: false,
        session: structuredClone(session),
        outboxId: input.outboxEvent ? '900' : null
      };
    },
    async claimOutboxBatch({ workerId }) {
      if (outboxDelivered || !outbox.length) return [];
      const event = outbox[0];
      return [{
        id: '900',
        lease_generation: '1',
        event_type: event.type,
        payload: structuredClone(event.payload),
        bot_id: scope.botId,
        project_id: scope.projectId,
        client_id: scope.clientId,
        client_telegram_user_id: '9001',
        telegram_user_id: scope.telegramUserId,
        attempts: 1,
        locked_by: workerId
      }];
    },
    async renewOutboxLease() { return true; },
    async completeOutbox() {
      outboxDelivered = true;
      return true;
    },
    async completeOutboxWithNotification(input) {
      outboxDelivered = true;
      notifications.push({
        notificationKind: input.notificationKind,
        payload: structuredClone(input.payload)
      });
      return { notificationId: '901' };
    },
    async failOutbox() { return { status: 'pending' }; }
  };
}

test('mocked customer conversation advances answers and formats media search results after dispatch', async () => {
  const scope = {
    botId: '92',
    projectId: '81',
    clientId: '73',
    telegramUserId: '7001'
  };
  const repository = createJourneyRepository(scope);
  const controller = createProductEngineConversationController({
    repository,
    clock: () => 1_800_000_000_000,
    createIdempotencyKey: () => 'journey_idem_12345678',
    createDedupeKey: () => 'journey_dedupe_12345678'
  });

  const commands = new Map();
  const listeners = new Map();
  const replies = [];
  const bot = {
    command(name, handler) { commands.set(name, handler); return this; },
    on(filter, handler) { listeners.set(filter, handler); return this; },
    catch() { return this; }
  };
  const dispatched = [];
  const service = {
    engineReadiness: [],
    async dispatch(input) {
      dispatched.push(input);
      // The production media search workflow returns an array of catalog items,
      // not an object containing status/items. Keep this fixture contract exact.
      return [{
        itemId: 'media-1',
        title: 'Approved catalog result',
        kind: 'movie',
        sourceId: 'source-1',
        accessType: 'free',
        sourceName: 'Approved source'
      }];
    }
  };

  registerCustomerBotHandlers(bot, {
    id: Number(scope.botId),
    project_id: Number(scope.projectId),
    client_id: Number(scope.clientId),
    name: 'Journey Test Bot'
  }, {
    productEngineTelegramRuntime: {
      conversations: controller,
      conversationRepository: repository,
      service
    }
  });

  // Start represents the command-side controller call after an engine has
  // passed the production readiness gate. The Telegram handler below exercises
  // the real inbound customer-message path.
  const started = await controller.start({
    scope,
    productKey: 'media',
    action: 'search_catalog',
    updateId: '200',
    updatePayload: { update_id: 200, message: { text: '/engine media search_catalog' } }
  });
  assert.equal(started.prompt.type, 'question');
  assert.equal(started.prompt.field, 'query');

  const onText = listeners.get('message:text');
  assert.equal(typeof onText, 'function');

  const makeContext = (updateId, text) => ({
    update: { update_id: updateId, message: { text } },
    from: { id: Number(scope.telegramUserId) },
    chat: { id: Number(scope.telegramUserId), type: 'private' },
    message: { text },
    async reply(message) { replies.push(message); }
  });

  await onText(makeContext(201, 'film'));
  assert.equal(replies.at(-1), 'ما الدولة أو المنطقة المطلوبة؟');
  assert.equal((await repository.getSession(scope)).state.answers.query, 'film');
  assert.equal((await repository.getSession(scope)).step_key, 'territory');

  await onText(makeContext(202, 'TR'));
  assert.equal(replies.at(-1), 'تم تسجيل طلبك في طابور التنفيذ.');
  const completedSession = await repository.getSession(scope);
  assert.equal(completedSession.status, 'completed');
  assert.deepEqual(completedSession.state.answers, { query: 'film', territory: 'TR' });

  const dispatch = createConversationOutboxDispatch(service);
  const worker = createProductEngineConversationOutboxWorker({
    repository,
    dispatch,
    workerId: 'journey-worker',
    batchSize: 5,
    leaseSeconds: 10,
    heartbeatIntervalMs: 1000,
    formatResultNotification: formatProductEngineResultNotification,
    logger: { error() {} }
  });
  const batch = await worker.processBatch();

  assert.equal(batch.claimed, 1);
  assert.equal(batch.delivered, 1);
  assert.equal(dispatched.length, 1);
  assert.deepEqual(dispatched[0], {
    clientTelegramUserId: '9001',
    actorTelegramUserId: '7001',
    projectId: '81',
    botId: '92',
    correlationId: 'tg:92:202',
    productKey: 'media',
    action: 'search_catalog',
    payload: { query: 'film', territory: 'TR' }
  });
  assert.equal(repository.notifications.length, 1);
  assert.equal(repository.notifications[0].notificationKind, 'execution_result');
  assert.equal(repository.notifications[0].payload.status, 'succeeded');
  assert.match(repository.notifications[0].payload.message, /Approved catalog result/);
  assert.match(repository.notifications[0].payload.message, /media-1/);
  assert.doesNotMatch(repository.notifications[0].payload.message, /accessUrl/);
  assert.equal(repository.notifications[0].payload.message.includes('https://'), false);
});
