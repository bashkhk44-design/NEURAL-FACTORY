'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createProductEngineConversationController } = require('../product-engine-conversation-controller');

function createRepository() {
  let session = null;
  const transitions = [];
  const receipts = new Map();
  return {
    transitions,
    async createSessionFromUpdate(input) {
      const receiptKey = String(input.scope.botId) + ':' + String(input.updateId);
      const payloadHash = JSON.stringify(input.updatePayload);
      if (receipts.has(receiptKey)) {
        if (receipts.get(receiptKey) !== payloadHash) {
          throw new Error('Telegram update id was replayed with a different payload');
        }
        return { created: false, duplicate: true, session, outboxId: null };
      }
      receipts.set(receiptKey, payloadHash);
      if (session) {
        return { created: false, duplicate: false, session, outboxId: null };
      }
      session = {
        id: '41', version: 1, status: input.status || 'active',
        state: input.state,
        flow_key: input.flowKey,
        step_key: input.stepKey
      };
      transitions.push(input);
      return { created: true, duplicate: false, session, outboxId: input.outboxEvent ? '900' : null };
    },
    async getSession() { return session; },
    async transitionFromUpdate(input) {
      const receiptKey = String(input.scope.botId) + ':' + String(input.updateId);
      const payloadHash = JSON.stringify(input.updatePayload);
      if (receipts.has(receiptKey)) {
        if (receipts.get(receiptKey) !== payloadHash) {
          throw new Error('Telegram update id was replayed with a different payload');
        }
        return { duplicate: true, session };
      }
      receipts.set(receiptKey, payloadHash);
      transitions.push(input);
      session = {
        ...session,
        version: session.version + 1,
        status: input.status,
        state: input.state,
        step_key: input.stepKey
      };
      return {
        duplicate: false,
        session,
        outboxId: input.outboxEvent ? '900' : null
      };
    }
  };
}

const scope = { botId: '7', projectId: '8', clientId: '9', telegramUserId: '10' };

test('asks one validated question at a time and atomically queues the completed action', async () => {
  const repository = createRepository();
  const controller = createProductEngineConversationController({
    repository,
    clock: () => 1_800_000_000_000,
    createIdempotencyKey: () => 'idem_key_12345678',
    createDedupeKey: () => 'dedupe_key_12345678'
  });

  const started = await controller.start({
    scope, productKey: 'media', action: 'search_catalog',
    updateId: '100', updatePayload: { update_id: 100, message: { text: '/media' } }
  });
  assert.equal(started.prompt.type, 'question');
  assert.equal(started.prompt.field, 'query');
  assert.equal(repository.transitions.length, 1);
  assert.equal(repository.transitions[0].updateId, '100');
  assert.equal(repository.transitions[0].stepKey, 'query');

  const second = await controller.answer({
    scope, updateId: '101',
    updatePayload: { update_id: 101, message: { text: 'film' } },
    value: 'film'
  });
  assert.equal(second.prompt.type, 'question');
  assert.equal(second.prompt.field, 'territory');
  assert.equal(repository.transitions.length, 2);
  assert.equal(repository.transitions[1].state.answers.query, 'film');

  const submitted = await controller.answer({
    scope, updateId: '102',
    updatePayload: { update_id: 102, message: { text: 'TR' } },
    value: 'tr'
  });
  assert.equal(submitted.prompt.type, 'submitted');
  assert.equal(repository.transitions.length, 3);
  const final = repository.transitions[2];
  assert.equal(final.status, 'completed');
  assert.equal(final.outboxEvent.type, 'product_engine.dispatch');
  assert.equal(final.outboxEvent.payload.productKey, 'media');
  assert.deepEqual(final.outboxEvent.payload.payload, {
    query: 'film',
    territory: 'TR'
  });
});

test('rejects a correlation id that does not match the verified Telegram update', async () => {
  const controller = createProductEngineConversationController({ repository: createRepository() });
  await assert.rejects(() => controller.start({
    scope, productKey: 'media', action: 'search_catalog',
    updateId: '149',
    updatePayload: { update_id: 149, message: { text: '/engine media search_catalog' } },
    correlationId: 'tg:7:148'
  }), /does not match the verified update identity/);
});

test('persists camelCase customer field names as lowercase step keys', async () => {
  const repository = createRepository();
  const controller = createProductEngineConversationController({
    repository,
    clock: () => 1_800_000_000_000
  });
  const started = await controller.start({
    scope, productKey: 'payments', action: 'create_payment',
    updateId: '150', updatePayload: { update_id: 150, message: { text: '/engine payments create_payment' } }
  });
  assert.equal(started.prompt.type, 'question');
  assert.equal(started.prompt.field, 'amountMinor');
  assert.equal(repository.transitions[0].stepKey, 'amount-minor');

  const next = await controller.answer({
    scope, updateId: '151',
    updatePayload: { update_id: 151, message: { text: '1250' } },
    value: '1250'
  });
  assert.equal(next.prompt.field, 'currency');
  assert.equal(repository.transitions[1].stepKey, 'currency');
});

test('Store checkout quote loads cart items from the trusted server resolver and never from customer input', async () => {
  const { createConversationServerValueResolver } = require('../customer-bot-worker');
  const lookups = [];
  const cartItems = [{ productId: 'sku-blue', quantity: 2 }];
  const resolveServerValues = createConversationServerValueResolver({
    pool: {
      async query(sql, params) {
        lookups.push({ sql, params });
        return { rowCount: 1, rows: [{ items: cartItems }] };
      }
    }
  });
  const repository = createRepository();
  const controller = createProductEngineConversationController({
    repository,
    resolveServerValues,
    clock: () => 1_800_000_000_000,
    createDedupeKey: () => 'store_cart_quote_dedupe_123'
  });
  const started = await controller.start({
    scope,
    productKey: 'store',
    action: 'request_checkout_quote',
    updateId: '199',
    updatePayload: { update_id: 199, message: { text: '/engine store request_checkout_quote' } }
  });
  assert.equal(started.prompt.type, 'submitted');
  assert.equal(lookups.length, 1);
  assert.deepEqual(lookups[0].params, ['8', '9', '10', '7']);
  const event = repository.transitions.at(-1).outboxEvent;
  assert.deepEqual(event.payload.productKey, 'store');
  assert.equal(event.payload.action, 'request_checkout_quote');
  assert.deepEqual(event.payload.payload.items, cartItems);
  assert.match(event.payload.payload.idempotencyKey, /^[A-Za-z0-9:_-]{8,160}$/);
  assert.match(lookups[0].sql, /cart\.bot_id = \$4/);
});

test('Store checkout confirmation revalidates the shopper-owned quoted order before dispatch', async () => {
  const { createConversationServerValueResolver } = require('../customer-bot-worker');
  const lookups = [];
  const resolveServerValues = createConversationServerValueResolver({
    pool: {
      async query(sql, params) {
        lookups.push({ sql, params });
        return { rowCount: 1, rows: [{ id: '77' }] };
      }
    }
  });
  const repository = createRepository();
  const controller = createProductEngineConversationController({
    repository, resolveServerValues,
    clock: () => 1_800_000_000_000,
    createDedupeKey: () => 'store_confirm_dedupe_123'
  });
  const started = await controller.start({
    scope, productKey: 'store', action: 'confirm_checkout',
    allowContextual: true, serverContext: { orderId: '77' },
    updateId: '202', updatePayload: { update_id: 202, message: { text: '/confirm 77' } }
  });
  assert.equal(started.prompt.type, 'confirmation');
  const submitted = await controller.confirm({
    scope, updateId: '203',
    updatePayload: { update_id: 203, message: { text: 'تأكيد' } }
  });
  assert.equal(submitted.prompt.type, 'submitted');
  assert.equal(lookups.length, 2);
  assert.deepEqual(lookups[0].params, lookups[1].params);
  assert.match(lookups[0].sql, /r\.payload->>'customerTelegramUserId' = \$4/);
  assert.deepEqual(repository.transitions.at(-1).outboxEvent.payload, {
    productKey: 'store',
    action: 'confirm_checkout',
    payload: { confirmed: true, orderId: '77' },
    correlationId: 'tg:7:203'
  });
});

test('Store payment conversation revalidates its server order reference at confirmation and queues the confirmed action', async () => {
  const { createConversationServerValueResolver } = require('../customer-bot-worker');
  const lookups = [];
  const resolveServerValues = createConversationServerValueResolver({
    pool: {
      async query(sql, params) {
        lookups.push({ sql, params });
        return { rowCount: 1, rows: [{ id: '77' }] };
      }
    }
  });
  const repository = createRepository();
  const controller = createProductEngineConversationController({
    repository,
    resolveServerValues,
    clock: () => 1_800_000_000_000,
    createDedupeKey: () => 'store_payment_dedupe_123'
  });
  const started = await controller.start({
    scope,
    productKey: 'store',
    action: 'create_payment',
    allowContextual: true,
    serverContext: { orderId: '77' },
    updateId: '200',
    updatePayload: { update_id: 200, message: { text: '/pay 77' } }
  });
  assert.equal(started.prompt.type, 'confirmation');
  assert.equal(lookups.length, 1);

  const submitted = await controller.confirm({
    scope,
    updateId: '201',
    updatePayload: { update_id: 201, message: { text: 'تأكيد' } }
  });
  assert.equal(submitted.prompt.type, 'submitted');
  assert.equal(lookups.length, 2);
  assert.deepEqual(lookups[0].params, lookups[1].params);
  const final = repository.transitions.at(-1);
  assert.equal(final.status, 'completed');
  assert.equal(final.outboxEvent.type, 'product_engine.dispatch');
  assert.deepEqual(final.outboxEvent.payload, {
    productKey: 'store',
    action: 'create_payment',
    payload: { confirmed: true, orderId: '77' },
    correlationId: 'tg:7:201'
  });
});

test('rejects unknown actions and contextual actions from the customer menu', async () => {
  const controller = createProductEngineConversationController({ repository: createRepository() });
  await assert.rejects(() => controller.start({
    scope, productKey: 'media', action: 'run_arbitrary',
    updateId: '1', updatePayload: { update_id: 1 }
  }), /Unknown product-engine customer action/);
  await assert.rejects(() => controller.start({
    scope, productKey: 'media', action: 'request_access',
    updateId: '2', updatePayload: { update_id: 2 }
  }), /Contextual actions cannot be started/);
});

test('optional fields can be skipped without fabricating a value', async () => {
  const repository = createRepository();
  const controller = createProductEngineConversationController({
    repository,
    clock: () => 1_800_000_000_000
  });
  const started = await controller.start({
    scope, productKey: 'topups', action: 'browse_offers',
    updateId: '200', updatePayload: { update_id: 200 }
  });
  assert.equal(started.prompt.field, 'query');
  const result = await controller.answer({
    scope, updateId: '201', updatePayload: { update_id: 201 }, value: null
  });
  assert.equal(result.prompt.type, 'submitted');
  assert.deepEqual(repository.transitions[1].outboxEvent.payload.payload, {});
});

test('requires verified numeric bot and Telegram user identifiers', async () => {
  const controller = createProductEngineConversationController({ repository: createRepository() });
  await assert.rejects(() => controller.start({
    scope: { botId: 'bot-7', telegramUserId: '10' },
    productKey: 'media', action: 'search_catalog',
    updateId: '1', updatePayload: { update_id: 1 }
  }), /verified customer bot and Telegram user scope/);
});


test('fails closed when an action needs a server-issued reference', async () => {
  const repository = createRepository();
  const controller = createProductEngineConversationController({ repository });
  await assert.rejects(() => controller.start({
    scope, productKey: 'booking', action: 'search_availability',
    updateId: '300', updatePayload: { update_id: 300 }
  }), /Missing server-issued serviceId/);
  assert.equal(repository.transitions.length, 0);
});


test('requires explicit confirmation before a contextual action is enqueued', async () => {
  const repository = createRepository();
  const controller = createProductEngineConversationController({
    repository,
    resolveServerValues: async () => ({ itemId: 'catalog-1', sourceId: 'source-1' }),
    clock: () => 1_800_000_000_000,
    createIdempotencyKey: () => 'idem_key_12345678',
    createDedupeKey: () => 'dedupe_key_12345678'
  });
  const started = await controller.start({
    scope, productKey: 'media', action: 'request_access',
    allowContextual: true,
    updateId: '400', updatePayload: { update_id: 400 }
  });
  assert.equal(started.prompt.type, 'question');
  assert.equal(started.prompt.field, 'territory');
  const confirmation = await controller.answer({
    scope, updateId: '401', updatePayload: { update_id: 401 }, value: 'TR'
  });
  assert.equal(confirmation.prompt.type, 'confirmation');
  await assert.rejects(() => controller.answer({
    scope, updateId: '402', updatePayload: { update_id: 402 }, value: 'yes'
  }), /Explicit customer confirmation/);
  const submitted = await controller.confirm({
    scope, updateId: '403', updatePayload: { update_id: 403 }
  });
  assert.equal(submitted.prompt.type, 'submitted');
  assert.deepEqual(repository.transitions[2].outboxEvent.payload.payload, {
    confirmed: true,
    itemId: 'catalog-1',
    sourceId: 'source-1',
    territory: 'TR',
    idempotencyKey: 'idem_key_12345678'
  });
});


test('rejects mismatched Telegram update IDs before creating a session', async () => {
  const repository = createRepository();
  const controller = createProductEngineConversationController({ repository });
  await assert.rejects(() => controller.start({
    scope, productKey: 'media', action: 'search_catalog',
    updateId: '501', updatePayload: { update_id: 502 }
  }), /matching update ID/);
  assert.equal(repository.transitions.length, 0);
  assert.equal(await repository.getSession(scope), null);
});


test('repeated start updates are idempotent and reject altered payload replays', async () => {
  const repository = createRepository();
  const controller = createProductEngineConversationController({ repository });
  const input = {
    scope, productKey: 'media', action: 'search_catalog',
    updateId: '601', updatePayload: { update_id: 601, message: { text: '/start' } }
  };
  const first = await controller.start(input);
  assert.equal(first.prompt.type, 'question');
  const duplicate = await controller.start(input);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.prompt.type, 'question');
  await assert.rejects(() => controller.start({
    ...input,
    updatePayload: { update_id: 601, message: { text: '/different' } }
  }), /replayed with a different payload/);
  assert.equal(repository.transitions.length, 1);
});


test('replayed completed answers return the persisted submitted state without dispatching twice', async () => {
  const repository = createRepository();
  const controller = createProductEngineConversationController({
    repository,
    clock: () => 1_800_000_000_000,
    createDedupeKey: () => 'dedupe_key_12345678'
  });
  await controller.start({
    scope, productKey: 'media', action: 'search_catalog',
    updateId: '701', updatePayload: { update_id: 701 }
  });
  await controller.answer({
    scope, updateId: '702', updatePayload: { update_id: 702 }, value: 'film'
  });
  const finalInput = {
    scope, updateId: '703', updatePayload: { update_id: 703 }, value: 'US'
  };
  const first = await controller.answer(finalInput);
  const transitionCount = repository.transitions.length;
  assert.equal(first.prompt.type, 'submitted');
  const retry = await controller.answer(finalInput);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.prompt.type, 'submitted');
  assert.equal(repository.transitions.length, transitionCount);
});

test('rejects malformed server-issued references before persisting a conversation session', async () => {
  const repository = createRepository();
  const controller = createProductEngineConversationController({
    repository,
    resolveServerValues: async () => ({ itemId: 'invalid reference', sourceId: 'source-1' })
  });
  await assert.rejects(() => controller.start({
    scope, productKey: 'media', action: 'request_access', allowContextual: true,
    updateId: '801', updatePayload: { update_id: 801 }
  }), /Server-issued itemId is invalid/);
  assert.equal(repository.transitions.length, 0);
  assert.equal(await repository.getSession(scope), null);
});


test('re-resolves server references immediately before dispatch and rejects revoked selections', async () => {
  const repository = createRepository();
  let resolutions = 0;
  const controller = createProductEngineConversationController({
    repository,
    resolveServerValues: async ({ serverContext }) => {
      resolutions += 1;
      if (serverContext?.phase === 'before_dispatch') {
        return { itemId: 'catalog-2', sourceId: 'source-1' };
      }
      return { itemId: 'catalog-1', sourceId: 'source-1' };
    },
    createIdempotencyKey: () => 'idem_key_12345678',
    createDedupeKey: () => 'dedupe_key_12345678'
  });

  await controller.start({
    scope, productKey: 'media', action: 'request_access', allowContextual: true,
    updateId: '901', updatePayload: { update_id: 901 }
  });
  await controller.answer({
    scope, updateId: '902', updatePayload: { update_id: 902 }, value: 'TR'
  });
  await assert.rejects(() => controller.confirm({
    scope, updateId: '903', updatePayload: { update_id: 903 }
  }), /changed or is no longer valid/);

  assert.equal(resolutions, 2);
  assert.equal(repository.transitions.length, 2);
  assert.equal(repository.transitions[1].status, 'active');
  assert.equal(repository.transitions[1].outboxEvent, undefined);
});

test('re-resolves unchanged server references before creating the dispatch event', async () => {
  const repository = createRepository();
  let resolutions = 0;
  const controller = createProductEngineConversationController({
    repository,
    resolveServerValues: async () => {
      resolutions += 1;
      return { itemId: 'catalog-1', sourceId: 'source-1' };
    },
    createIdempotencyKey: () => 'idem_key_12345678',
    createDedupeKey: () => 'dedupe_key_12345678'
  });

  await controller.start({
    scope, productKey: 'media', action: 'request_access', allowContextual: true,
    updateId: '911', updatePayload: { update_id: 911 }
  });
  await controller.answer({
    scope, updateId: '912', updatePayload: { update_id: 912 }, value: 'TR'
  });
  const submitted = await controller.confirm({
    scope, updateId: '913', updatePayload: { update_id: 913 }
  });

  assert.equal(submitted.prompt.type, 'submitted');
  assert.equal(resolutions, 2);
  assert.deepEqual(repository.transitions[2].outboxEvent.payload.payload, {
    confirmed: true,
    itemId: 'catalog-1',
    sourceId: 'source-1',
    territory: 'TR',
    idempotencyKey: 'idem_key_12345678'
  });
});
