'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('importing telegram master exposes a factory without starting runtime', () => {
  const beforeSigterm = process.listenerCount('SIGTERM');
  const beforeSigint = process.listenerCount('SIGINT');
  const beforeReady = process.listenerCount('boss:runtime-ready');

  const master = require('../telegram-master');

  assert.equal(typeof master.createMasterRuntime, 'function');
  assert.equal(process.listenerCount('SIGTERM'), beforeSigterm);
  assert.equal(process.listenerCount('SIGINT'), beforeSigint);
  assert.equal(process.listenerCount('boss:runtime-ready'), beforeReady);
});


test('injected master webhook runtime handles updates without starting polling or loading Node dependencies', async () => {
  const { createMasterRuntime } = require('../telegram-master');
  const handled = [];
  let startCalls = 0;
  let initCalls = 0;
  let registeredHandlers = 0;
  const registeredCommands = [];
  const callbackHandlers = [];
  const poolQueries = [];

  const fakeBot = {
    async init() { initCalls += 1; },
    command(name) { registeredCommands.push(name); registeredHandlers += 1; return this; },
    callbackQuery(pattern, handler) { registeredHandlers += 1; callbackHandlers.push({ pattern, handler }); return this; },
    on() { registeredHandlers += 1; return this; },
    catch() { return this; },
    async handleUpdate(update) { handled.push(update); return 'master-handled'; },
    async start() { startCalls += 1; throw new Error('master polling must not start in webhook mode'); },
    async stop() { startCalls += 100; }
  };

  const noop = async () => null;
  const releaseDecisions = [];
  const dependencies = {
    Bot: class FakeBot {},
    Keyboard: class FakeKeyboard {},
    InlineKeyboard: class FakeInlineKeyboard {},
    isPrivateAdmin: (ctx, configuredAdminId) => String(ctx?.from?.id || '') === String(configuredAdminId) && ctx?.chat?.type === 'private',
    pool: { async query(...args) { poolQueries.push(args); return { rows: [], rowCount: 0 }; }, end: noop },
    initDatabase: noop,
    insertTelegramBot: noop,
    acquireTelegramRuntimeLock: noop,
    isTelegramRuntimeLockHeld: noop,
    releaseTelegramRuntimeLock: noop,
    setRuntimeLockFailureHandler: noop,
    startBotRuntime: noop,
    stopBotRuntime: noop,
    startBotById: noop,
    stopBotById: noop,
    getRunningBotCount: noop,
    getBotRuntimeStatus: noop,
    createProjectAiJob: noop,
    getLatestCompletedProjectAiJob: noop,
    startProjectAiJobAttempt: noop,
    completeProjectAiJobAttempt: noop,
    failProjectAiJobAttempt: noop,
    recoverInterruptedProjectAiJobs: noop,
    getProjectApprovalState: noop,
    approveProjectMilestone: noop,
    buildConstructionPoints: () => ({ sections: [] }),
    startIntakeBot: noop,
    stopIntakeBot: noop,
    analyzeProject: noop,
    designProject: noop,
    runProjectPipeline: noop,
    getGeminiModel: noop,
    getReleaseCandidate: noop,
    decideRelease: async input => { releaseDecisions.push(input); return { status: 'rejected', release_version: 1, project_id: 7 }; },
    authorizeDeployment: noop,
    reviewDeploymentReadiness: noop,
    formatDeploymentReadinessReview: noop,
    enqueueDeploymentPreflight: noop,
    getLatestDeploymentPreflightJob: noop,
    formatDeploymentPreflightJob: noop,
    createProductEngineService: () => ({ topupsCatalog: {}, manualPaymentCatalog: {} }),
    createProductEngineTelegramAuthorizers: () => ({
      authorizeOwner: async () => true,
      authorizeStaff: async () => false
    }),
    createProductEngineManualOperationsTelegram: require('../product-engine-manual-operations-telegram').createProductEngineManualOperationsTelegram,
    createProductEngineTelegramRuntime: () => ({ privileged: { dispatch: noop } }),
    createProductEngineCustomApprovalTelegram: require('../product-engine-custom-approval-telegram').createProductEngineCustomApprovalTelegram
  };

  const runtime = createMasterRuntime({
    env: {},
    token: 'injected-master-token',
    adminId: '12345',
    dependencies,
    createBot: token => {
      assert.equal(token, 'injected-master-token');
      return fakeBot;
    }
  });
  const webhook = await runtime.createWebhookRuntime();

  assert.equal(initCalls, 1, 'master bot must initialize before webhook updates');

  assert.ok(registeredHandlers > 0, 'master handlers should be registered');
  for (const name of ['manual-operations', 'topup-complete', 'topup-fail', 'topup-refund-complete', 'payment-complete', 'payment-fail', 'custom-pending', 'custom-approve']) {
    assert.ok(registeredCommands.includes(name), 'master bot should register /' + name);
  }
  assert.equal(startCalls, 0, 'creating a webhook runtime must not start polling');

  const adminPage = callbackHandlers.find(item => item.pattern instanceof RegExp && item.pattern.test('bots:page:0'));
  assert.ok(adminPage, 'master bot must register the protected bot-list callback');
  let deniedCallback;
  const queryCountBeforeDeniedCallback = poolQueries.length;
  await adminPage.handler({
    from: { id: 99999 },
    chat: { type: 'private' },
    match: ['bots:page:0', '0'],
    async answerCallbackQuery(options) { deniedCallback = options; }
  });
  assert.equal(deniedCallback.text, 'غير مصرح لك.');
  assert.equal(poolQueries.length, queryCountBeforeDeniedCallback, 'unauthorized callback must not reach protected database work');

  const customerRelease = callbackHandlers.find(item =>
    item.pattern instanceof RegExp && item.pattern.test('project:release:customer:rejected:77')
  );
  assert.ok(customerRelease, 'customer release decision callback must be registered');
  const customerReplies = [];
  await customerRelease.handler({
    from: { id: 88888 },
    chat: { type: 'private' },
    match: ['project:release:customer:rejected:77', 'rejected', '77'],
    async answerCallbackQuery() {},
    async reply(message) { customerReplies.push(message); },
    api: { async sendMessage() {} }
  });
  assert.deepEqual(releaseDecisions, [{
    releaseId: '77',
    role: 'customer',
    telegramUserId: 88888,
    decision: 'rejected'
  }]);
  assert.equal(customerReplies.length, 1, 'customer decision must be delegated to release authorization logic');
  assert.equal(await webhook.handleUpdate({ update_id: 456, message: { text: '/start' } }), 'master-handled');
  assert.equal(handled.length, 1);
  assert.equal(handled[0].update_id, 456);
  assert.throws(() => webhook.handleUpdate({ update_id: -1 }), /valid Telegram update/);
  await webhook.stop();
  assert.throws(() => webhook.handleUpdate({ update_id: 457 }), /stopped/);
  assert.equal(startCalls, 0);
});
