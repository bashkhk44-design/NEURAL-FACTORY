'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerCustomerBotHandlers, formatCustomerProductMenu, isCustomerEngineReady } = require('../customer-bot');

test('shared customer bot factory registers start, help, and products commands', async () => {
  const handlers = new Map();
  let errorHandler;
  const bot = {
    command(name, handler) {
      handlers.set(name, handler);
      return this;
    },
    catch(handler) {
      errorHandler = handler;
      return this;
    }
  };
  const replies = [];

  registerCustomerBotHandlers(bot, { id: 17, name: 'Test Activity' });

  assert.equal(typeof errorHandler, 'function');
  assert.deepEqual([...handlers.keys()], ['start', 'help', 'products', 'engine', 'media-details', 'media-access', 'confirm', 'track', 'cancel-order', 'pay', 'cancel']);

  await handlers.get('start')({ reply: async text => replies.push(text) });
  await handlers.get('help')({ reply: async text => replies.push(text) });
  await handlers.get('products')({ reply: async text => replies.push(text) });

  assert.equal(replies.length, 3);
  assert.match(replies[0], /أهلاً بك في Test Activity/);
  assert.match(replies[0], /\/products/);
  assert.match(replies[1], /مساعدة Test Activity/);
  assert.match(replies[1], /\/products/);
  assert.match(replies[1], /\/confirm/);
  assert.match(replies[1], /\/track/);
  assert.match(replies[1], /\/media-details/);
  assert.match(replies[2], /قيد الإعداد/);
  assert.match(replies[2], /لن تظهر أي خدمة/);
});

test('customer bot exposes order confirmation, tracking, and cancellation commands', async () => {
  const commands = new Map();
  const bot = {
    command(name, handler) { commands.set(name, handler); return this; },
    catch() { return this; }
  };
  registerCustomerBotHandlers(bot, { id: 17, name: 'Store Bot' }, {
    productEngineTelegramRuntime: { conversations: {}, service: {} }
  });
  for (const name of ['confirm', 'track', 'cancel-order']) {
    assert.equal(typeof commands.get(name), 'function');
  }
  const replies = [];
  const ctx = { match: 'not-an-order', reply: async value => replies.push(value) };
  await commands.get('confirm')(ctx);
  await commands.get('track')(ctx);
  await commands.get('cancel-order')(ctx);
  assert.equal(replies.length, 3);
  assert.ok(replies.every(value => /رقم الطلب الصحيح/.test(value)));
});

test('customer product menu exposes only implemented engines with no unresolved integrations', () => {
  const engines = [
    { productKey: 'custom', displayName: 'طلبات مخصصة', implementationStatus: 'contract_only', customerFlows: ['submit_requirements'], requiredIntegrations: [] },
    { productKey: 'store', displayName: 'متجر', implementationStatus: 'implemented', acceptanceEvidence: ['test.product-engine.store.checkout'], unresolvedIntegrations: [], customerFlows: ['browse'], customerActions: ['browse_products'], requiredIntegrations: ['tenant_scoped_catalog'], adapterReadiness: { ready: true, missing: [] } },
    { productKey: 'support', displayName: 'دعم', implementationStatus: 'implemented', customerFlows: [], requiredIntegrations: [] },
    { productKey: 'media', displayName: 'وسائط', implementationStatus: 'implemented', customerFlows: ['search'], requiredIntegrations: ['licensed_catalog_source'] }
  ];
  const output = formatCustomerProductMenu(engines);
  assert.match(output, /1\. متجر/);
  assert.doesNotMatch(output, /طلبات مخصصة/);
  assert.doesNotMatch(output, /دعم/);
  assert.doesNotMatch(output, /وسائط/);
});

test('customer product menu can expose one ready capability while its engine remains contract-only', () => {
  const store = {
    productKey: 'store', displayName: 'متجر', implementationStatus: 'contract_only',
    customerFlows: ['browse_products'], customerActions: ['browse_products', 'request_checkout_quote'],
    privilegedActions: [], internalActions: [], requiredIntegrations: ['owner_catalog_management_ui'],
    acceptanceEvidence: [], unresolvedIntegrations: ['adapters.store.quoteCart']
  };
  const live = [{
    productKey: 'store', ready: false,
    adapterReadiness: { ready: false, missing: ['adapters.store.quoteCart'] },
    unresolvedIntegrations: ['adapters.store.quoteCart'],
    capabilities: {
      browse_products: {
        ready: true, missing: [],
        acceptanceEvidence: ['test.store.telegram-postgres-acceptance']
      }
    }
  }];
  assert.match(formatCustomerProductMenu([store], live), /1\\. متجر/);
});

test('customer engine readiness fails closed for missing or unresolved integration metadata', () => {
  assert.equal(isCustomerEngineReady({
    implementationStatus: 'implemented',
    displayName: 'Valid',
    customerFlows: ['browse'],
    customerActions: ['browse_products'],
    requiredIntegrations: ['tenant_scoped_catalog'],
    acceptanceEvidence: ['test.product-engine.store.checkout'],
    unresolvedIntegrations: [],
    adapterReadiness: { ready: true, missing: [] }
  }), true);
  assert.equal(isCustomerEngineReady({
    implementationStatus: 'implemented',
    displayName: 'Missing adapters',
    customerFlows: ['browse'],
    customerActions: ['browse_products'],
    requiredIntegrations: ['tenant_scoped_catalog'],
    acceptanceEvidence: ['test.product-engine.store.checkout'],
    unresolvedIntegrations: ['adapters.store.quoteCart'],
    adapterReadiness: { ready: false, missing: ['adapters.store.quoteCart'] }
  }), false);
  assert.equal(isCustomerEngineReady({
    implementationStatus: 'implemented',
    displayName: 'Unresolved',
    customerFlows: ['browse'],
    customerActions: ['browse_products'],
    requiredIntegrations: ['postgres_inventory'],
    acceptanceEvidence: ['test.product-engine.store.checkout'],
    unresolvedIntegrations: ['postgres_inventory'],
    adapterReadiness: { ready: false, missing: ['postgres_inventory'] }
  }), false);
  assert.equal(isCustomerEngineReady({
    implementationStatus: 'implemented',
    displayName: 'Missing metadata',
    customerFlows: ['browse'],
    requiredIntegrations: ['tenant_scoped_catalog'],
    acceptanceEvidence: ['test.product-engine.store.checkout'],
    unresolvedIntegrations: []
  }), false);
  assert.equal(isCustomerEngineReady({
    implementationStatus: 'implemented',
    displayName: '   ',
    customerFlows: ['browse'],
    requiredIntegrations: []
  }), false);
});

test('customer product menu fails closed for malformed registry input', () => {
  assert.throws(() => formatCustomerProductMenu(null), /must be an array/);
});

test('webhook customer bot error handler rethrows failures for durable retry', async () => {
  let errorHandler;
  const bot = {
    command() { return this; },
    catch(handler) { errorHandler = handler; return this; }
  };
  registerCustomerBotHandlers(bot, { id: 18, name: 'Webhook Activity' }, { propagateErrors: true });
  const failure = new Error('Telegram sendMessage failed');
  assert.throws(
    () => errorHandler({ error_code: 500, message: failure.message }),
    error => error.error_code === 500 && error.message === failure.message
  );
});


test('customer bot routes private Telegram text updates into the durable conversation controller', async () => {
  const commands = new Map();
  const listeners = new Map();
  const calls = [];
  const bot = {
    command(name, handler) { commands.set(name, handler); return this; },
    on(filter, handler) { listeners.set(filter, handler); return this; },
    catch() { return this; }
  };
  const runtime = {
    conversationRepository: { async getSession() { return { status: 'active', step_key: 'query' }; } },
    conversations: {
      async answer(input) { calls.push({ method: 'answer', input }); return { prompt: { type: 'question', field: 'territory' } }; },
      async confirm(input) { calls.push({ method: 'confirm', input }); return { prompt: { type: 'submitted' } }; },
      async cancel(input) { calls.push({ method: 'cancel', input }); return {}; },
      async start(input) { calls.push({ method: 'start', input }); return { prompt: { type: 'question', field: 'query' } }; }
    },
    service: { engineReadiness: [] }
  };
  const { registerCustomerBotHandlers } = require('../customer-bot');
  registerCustomerBotHandlers(bot, {
    id: 17, project_id: 8, client_id: 9, name: 'Test Activity'
  }, { productEngineTelegramRuntime: runtime });
  const replies = [];
  const update = { update_id: 901, message: { text: 'movie' } };
  await listeners.get('message:text')({
    update, from: { id: 10 }, chat: { id: 10, type: 'private' },
    message: { text: 'movie' }, reply: async text => replies.push(text)
  });
  assert.equal(calls[0].method, 'answer');
  assert.deepEqual(calls[0].input.scope, {
    botId: '17', projectId: '8', clientId: '9', telegramUserId: '10'
  });
  assert.equal(calls[0].input.updateId, '901');
  assert.equal(calls[0].input.correlationId, 'tg:17:901');
  assert.equal(calls[0].input.value, 'movie');
  assert.match(replies[0], /الدولة أو المنطقة/);
});

test('customer bot uses explicit confirmation handler and preserves update identity', async () => {
  const listeners = new Map();
  const calls = [];
  const bot = {
    command() { return this; },
    on(filter, handler) { listeners.set(filter, handler); return this; },
    catch() { return this; }
  };
  const runtime = {
    conversationRepository: { async getSession() { return { status: 'active', step_key: 'accepted', state: { productKey: 'services', action: 'accept_delivery' } }; } },
    conversations: {
      async answer(input) { calls.push({ method: 'answer', input }); return { prompt: null }; },
      async confirm(input) { calls.push({ method: 'confirm', input }); return { prompt: { type: 'submitted' } }; }
    }
  };
  const { registerCustomerBotHandlers } = require('../customer-bot');
  registerCustomerBotHandlers(bot, { id: 17, project_id: 8, client_id: 9, name: 'Test' }, {
    productEngineTelegramRuntime: runtime
  });
  const ctx = {
    update: { update_id: 902 }, from: { id: 10 }, chat: { id: 10, type: 'private' },
    message: { text: 'تأكيد' }, reply: async () => {}
  };
  await listeners.get('message:text')(ctx);
  assert.equal(calls[0].method, 'confirm');
  assert.equal(calls[0].input.updateId, '902');
  assert.equal(calls[0].input.correlationId, 'tg:17:902');
  assert.deepEqual(calls[0].input.updatePayload, ctx.update);
});

test('customer bot refuses conversation input from group chats', async () => {
  const listeners = new Map();
  const bot = {
    command() { return this; },
    on(filter, handler) { listeners.set(filter, handler); return this; },
    catch() { return this; }
  };
  const runtime = { conversations: { async answer() { throw new Error('must not dispatch'); } } };
  const { registerCustomerBotHandlers } = require('../customer-bot');
  registerCustomerBotHandlers(bot, { id: 17, project_id: 8, client_id: 9, name: 'Test' }, {
    productEngineTelegramRuntime: runtime
  });
  await assert.rejects(() => listeners.get('message:text')({
    update: { update_id: 903 }, from: { id: 10 }, chat: { id: -100, type: 'group' },
    message: { text: 'attack' }, reply: async () => {}
  }), /المحادثات متاحة فقط/);
});

test('customer engine start remains closed when runtime readiness is absent', async () => {
  const commands = new Map();
  const bot = {
    command(name, handler) { commands.set(name, handler); return this; },
    on() { return this; },
    catch() { return this; }
  };
  const runtime = {
    conversations: { async start() { throw new Error('must not start'); } },
    service: { engineReadiness: [] }
  };
  const { registerCustomerBotHandlers } = require('../customer-bot');
  registerCustomerBotHandlers(bot, { id: 17, project_id: 8, client_id: 9, name: 'Test' }, {
    productEngineTelegramRuntime: runtime
  });
  const replies = [];
  await commands.get('engine')({
    match: 'media search_catalog',
    update: { update_id: 904 },
    from: { id: 10 }, chat: { id: 10, type: 'private' },
    reply: async text => replies.push(text)
  });
  assert.match(replies[0], /غير جاهز/);
});


test('customer product menu uses live service adapter readiness rather than stale registry metadata', () => {
  const engine = {
    productKey: 'store', displayName: 'متجر',
    implementationStatus: 'implemented',
    acceptanceEvidence: ['test.product-engine.store.checkout'],
    customerFlows: ['browse'],
    customerActions: ['browse_products'],
    requiredIntegrations: ['tenant_scoped_catalog'],
    unresolvedIntegrations: []
  };
  assert.match(
    formatCustomerProductMenu([engine], [{ productKey: 'store', ready: true, missing: [] }]),
    /1\. متجر/
  );
  assert.match(
    formatCustomerProductMenu([engine], [{ productKey: 'store', ready: false, missing: ['adapters.store.listProducts'] }]),
    /قيد الإعداد/
  );
});


test('customer /engine command permits ready browse capability but blocks sibling Store actions', async () => {
  const commands = new Map();
  const started = [];
  const bot = {
    command(name, handler) { commands.set(name, handler); return this; },
    on() { return this; },
    catch() { return this; }
  };
  const runtime = {
    conversations: {
      async start(input) { started.push(input); return { prompt: { type: 'question', field: 'query' } }; }
    },
    service: {
      engineReadiness: [{
        productKey: 'store', ready: false,
        adapterReadiness: { ready: false, missing: ['adapters.store.quoteCart'] },
        unresolvedIntegrations: ['adapters.store.quoteCart'],
        capabilities: {
          browse_products: {
            ready: true, missing: [],
            acceptanceEvidence: ['test.store.telegram-postgres-acceptance']
          }
        }
      }]
    }
  };
  registerCustomerBotHandlers(bot, { id: 17, project_id: 8, client_id: 9, name: 'Store' }, {
    productEngineTelegramRuntime: runtime
  });
  const replies = [];
  const context = action => ({
    match: 'store ' + action,
    update: { update_id: 906, message: { text: '/engine store ' + action } },
    from: { id: 10 }, chat: { id: 10, type: 'private' },
    reply: async value => replies.push(value)
  });
  await commands.get('engine')(context('browse_products'));
  assert.equal(started.length, 1);
  assert.equal(started[0].action, 'browse_products');
  assert.equal(replies[0], 'ما الذي تبحث عنه؟');
  await commands.get('engine')(context('request_checkout_quote'));
  assert.equal(started.length, 1);
  assert.match(replies[1], /غير جاهز للتشغيل/);
});

test('customer bot recognizes confirmation field names other than confirmed', async () => {
  const listeners = new Map();
  const calls = [];
  const bot = {
    command() { return this; },
    on(filter, handler) { listeners.set(filter, handler); return this; },
    catch() { return this; }
  };
  const runtime = {
    conversationRepository: { async getSession() {
      return {
        status: 'active', step_key: 'accepted',
        state: { productKey: 'services', action: 'accept_delivery' }
      };
    } },
    conversations: {
      async answer(input) { calls.push({ method: 'answer', input }); return { prompt: null }; },
      async confirm(input) { calls.push({ method: 'confirm', input }); return { prompt: { type: 'submitted' } }; }
    }
  };
  registerCustomerBotHandlers(bot, { id: 17, project_id: 8, client_id: 9, name: 'Test' }, {
    productEngineTelegramRuntime: runtime
  });
  await listeners.get('message:text')({
    update: { update_id: 905 }, from: { id: 10 }, chat: { id: 10, type: 'private' },
    message: { text: 'تأكيد' }, reply: async () => {}
  });
  assert.equal(calls[0].method, 'confirm');
  assert.equal(calls[0].input.updateId, '905');
});


test('submitted conversation prompt reports queue acceptance without promising an unimplemented notification', () => {
  const { formatPrompt } = require('../customer-bot');
  assert.equal(formatPrompt({ type: 'submitted' }), 'تم تسجيل طلبك في طابور التنفيذ.');
});


test('customer pay command fails closed while Store remains contract-only', async () => {
  const commands = new Map();
  let started = false;
  const bot = {
    command(name, handler) { commands.set(name, handler); return this; },
    on() { return this; },
    catch() { return this; }
  };
  const runtime = {
    conversations: { async start() { started = true; } },
    service: {
      engineReadiness: [{ productKey: 'store', ready: true, missing: [] }]
    }
  };
  registerCustomerBotHandlers(bot, {
    id: 17, project_id: 8, client_id: 9, name: 'Store'
  }, { productEngineTelegramRuntime: runtime });
  const replies = [];
  await commands.get('pay')({
    match: '77',
    update: { update_id: 910, message: { text: '/pay 77' } },
    from: { id: 10 },
    chat: { id: 10, type: 'private' },
    reply: async value => replies.push(value)
  });
  assert.equal(started, false);
  assert.match(replies[0], /غير جاهزة للدفع/);
});

test('customer pay command rejects malformed order IDs before starting a conversation', async () => {
  const commands = new Map();
  let started = false;
  const bot = {
    command(name, handler) { commands.set(name, handler); return this; },
    on() { return this; },
    catch() { return this; }
  };
  registerCustomerBotHandlers(bot, { id: 17, project_id: 8, client_id: 9, name: 'Store' }, {
    productEngineTelegramRuntime: {
      conversations: { async start() { started = true; } },
      service: { engineReadiness: [{ productKey: 'store', ready: true, missing: [] }] }
    }
  });
  const replies = [];
  await commands.get('pay')({
    match: '77; DROP TABLE product_engine_records',
    update: { update_id: 911 },
    from: { id: 10 },
    chat: { id: 10, type: 'private' },
    reply: async value => replies.push(value)
  });
  assert.equal(started, false);
  assert.match(replies[0], /الصيغة/);
});


test('customer media access command is registered but remains blocked while media engine is not ready', async () => {
  const commands = new Map();
  let started = false;
  const bot = {
    command(name, handler) { commands.set(name, handler); return this; },
    on() { return this; },
    catch() { return this; }
  };
  registerCustomerBotHandlers(bot, {
    id: 17, project_id: 8, client_id: 9, name: 'Media Bot'
  }, {
    productEngineTelegramRuntime: {
      conversations: { async start() { started = true; } },
      service: { engineReadiness: [{ productKey: 'media', ready: true, missing: [] }] }
    }
  });
  const replies = [];
  const ctx = {
    match: 'media_42',
    update: { update_id: 920, message: { text: '/media-access media_42' } },
    from: { id: 10 }, chat: { id: 10, type: 'private' },
    reply: async value => replies.push(value)
  };
  await commands.get('media-access')(ctx);
  assert.equal(started, false);
  assert.match(replies[0], /غير جاهز/);
});

test('customer media access command rejects arbitrary references before resolver startup', async () => {
  const commands = new Map();
  let started = false;
  const bot = {
    command(name, handler) { commands.set(name, handler); return this; },
    on() { return this; },
    catch() { return this; }
  };
  registerCustomerBotHandlers(bot, { id: 17, project_id: 8, client_id: 9, name: 'Media Bot' }, {
    productEngineTelegramRuntime: {
      conversations: { async start() { started = true; } },
      service: { engineReadiness: [] }
    }
  });
  const replies = [];
  await commands.get('media-access')({
    match: 'https://attacker.invalid/item',
    update: { update_id: 921 },
    from: { id: 10 }, chat: { id: 10, type: 'private' },
    reply: async value => replies.push(value)
  });
  assert.equal(started, false);
  assert.match(replies[0], /الصيغة/);
});


test('customer bot logs a fixed safe summary instead of provider-controlled error text', () => {
  let errorHandler;
  const bot = {
    command() { return this; },
    catch(handler) { errorHandler = handler; return this; }
  };
  registerCustomerBotHandlers(bot, { id: 901, name: 'Redaction Test' });
  const originalError = console.error;
  const captured = [];
  console.error = (...args) => captured.push(args);
  try {
    errorHandler({ error_code: 500, message: 'provider token SECRET_VALUE must never be logged' });
  } finally {
    console.error = originalError;
  }
  assert.equal(captured.length, 1);
  assert.equal(captured[0][0], 'CUSTOMER BOT 901 UPDATE ERROR:');
  assert.equal(captured[0][1], 'Customer bot update failed');
  assert.doesNotMatch(JSON.stringify(captured), /SECRET_VALUE/);
});


test('customer media details command is registered and remains fail-closed before engine acceptance', async () => {
  const commands = new Map();
  let started = false;
  const bot = {
    command(name, handler) { commands.set(name, handler); return this; },
    on() { return this; },
    catch() { return this; }
  };
  registerCustomerBotHandlers(bot, {
    id: 17, project_id: 8, client_id: 9, name: 'Media Bot'
  }, {
    productEngineTelegramRuntime: {
      conversations: { async start() { started = true; } },
      service: { engineReadiness: [{ productKey: 'media', ready: true, missing: [] }] }
    }
  });
  const replies = [];
  await commands.get('media-details')({
    match: 'movie_42',
    update: { update_id: 922, message: { text: '/media-details movie_42' } },
    from: { id: 10 }, chat: { id: 10, type: 'private' },
    reply: async value => replies.push(value)
  });
  assert.equal(started, false);
  assert.match(replies[0], /غير جاهز/);
});
