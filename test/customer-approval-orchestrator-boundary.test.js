'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createIntakeRuntime } = require('../intake-bot');
const { createOrchestrationSpecFingerprint } = require('../approved-orchestration-plan');

test('customer approval callback persists an approved dry-run plan without authorizing dispatch', async () => {
  const handlers = new Map();
  const savedApprovals = [];
  const replies = [];
  const session = {
    project_id: 731,
    step: 'review',
    data: {
      projectName: 'متجر تجريبي',
      orchestrationAnalysis: {
        summary: 'متجر إلكتروني',
        requestedCapabilityKeys: ['product.store.browse_products', 'product.custom_ai.generate_report'],
        missingRequirements: [],
        requiresCustomBuild: true
      }
    }
  };
  session.data.orchestrationPlan = {
    sourceFingerprint: createOrchestrationSpecFingerprint(session.data)
  };

  const fakeBot = {
    command() { return this; },
    callbackQuery(trigger, handler) { handlers.set(String(trigger), handler); return this; },
    on() { return this; },
    catch() { return this; },
    async init() {},
    async start() { throw new Error('webhook test must not start polling'); },
    async stop() {}
  };

  class FakeInlineKeyboard {
    text() { return this; }
    row() { return this; }
  }

  const noop = async () => null;
  const dependencies = {
    Bot: class FakeBot {},
    InlineKeyboard: FakeInlineKeyboard,
    pool: { query: noop },
    createClientProjectWithSession: noop,
    setProjectBusinessType: noop,
    updateProjectName: noop,
    updateClientProjectStatus: noop,
    addConversationMessage: noop,
    getIntakeSession: async userId => userId === 445566 ? session : null,
    getProjectConversation: async () => [],
    saveIntakeSession: noop,
    deleteIntakeSession: noop,
    approveProjectSpec: async input => {
      savedApprovals.push(input);
      return { version: 4 };
    },
    processIntakeTurn: noop,
    advanceFallbackIntake: () => ({ data: {}, assistantMessage: 'fallback' })
  };

  const runtime = createIntakeRuntime({ dependencies, createBot: () => fakeBot });
  const webhook = await runtime.createWebhookRuntime({ token: 'injected-test-token' });

  try {
    const approve = handlers.get('review:approve');
    assert.equal(typeof approve, 'function');

    const ctx = {
      from: { id: 445566, first_name: 'Test' },
      update: { update_id: 9911 },
      async answerCallbackQuery() {},
      async reply(message) { replies.push(message); }
    };

    await approve(ctx);

    assert.equal(savedApprovals.length, 1);
    assert.equal(savedApprovals[0].telegramUserId, 445566);
    assert.equal(savedApprovals[0].projectId, 731);
    assert.equal(savedApprovals[0].spec.orchestrationPlan.approvalState, 'customer_approved');
    assert.equal(savedApprovals[0].spec.orchestrationPlan.requiresCustomerApproval, false);
    assert.equal(savedApprovals[0].spec.orchestrationPlan.dispatchAllowed, false);
    assert.deepEqual(savedApprovals[0].spec.orchestrationPlan.sideEffects, []);
    assert.match(replies[0], /تم اعتماد مواصفات مشروعك بنجاح/);
  } finally {
    await webhook.stop();
  }
});

test('customer approval callback refuses a session outside the review state', async () => {
  const handlers = new Map();
  let approvalCalls = 0;

  const fakeBot = {
    command() { return this; },
    callbackQuery(trigger, handler) { handlers.set(String(trigger), handler); return this; },
    on() { return this; },
    catch() { return this; },
    async init() {},
    async start() { throw new Error('webhook test must not start polling'); },
    async stop() {}
  };

  class FakeInlineKeyboard {
    text() { return this; }
    row() { return this; }
  }

  const noop = async () => null;
  const dependencies = {
    Bot: class FakeBot {},
    InlineKeyboard: FakeInlineKeyboard,
    pool: { query: noop },
    createClientProjectWithSession: noop,
    setProjectBusinessType: noop,
    updateProjectName: noop,
    updateClientProjectStatus: noop,
    addConversationMessage: noop,
    getIntakeSession: async () => ({ project_id: 732, step: 'ai_intake', data: {} }),
    getProjectConversation: async () => [],
    saveIntakeSession: noop,
    deleteIntakeSession: noop,
    approveProjectSpec: async () => { approvalCalls += 1; return { version: 1 }; },
    processIntakeTurn: noop,
    advanceFallbackIntake: () => ({ data: {}, assistantMessage: 'fallback' })
  };

  const runtime = createIntakeRuntime({ dependencies, createBot: () => fakeBot });
  const webhook = await runtime.createWebhookRuntime({ token: 'injected-test-token' });

  try {
    const alerts = [];
    await handlers.get('review:approve')({
      from: { id: 445566 },
      async answerCallbackQuery(value) { alerts.push(value); },
      async reply() {}
    });

    assert.equal(approvalCalls, 0);
    assert.match(alerts[0].text, /لا يوجد طلب جاهز للاعتماد/);
  } finally {
    await webhook.stop();
  }
});


test('customer approval refuses missing central analysis and reopens intake for a safe retry', async () => {
  const handlers = new Map();
  const savedSessions = [];
  const replies = [];
  const alerts = [];
  let approvalCalls = 0;
  const session = {
    project_id: 733,
    step: 'review',
    data: {
      projectName: 'متجر احتياطي',
      description: 'متجر إلكتروني',
      aiFallback: true
    }
  };

  const fakeBot = {
    command() { return this; },
    callbackQuery(trigger, handler) { handlers.set(String(trigger), handler); return this; },
    on() { return this; },
    catch() { return this; },
    async init() {},
    async start() { throw new Error('webhook test must not start polling'); },
    async stop() {}
  };

  class FakeInlineKeyboard {
    text() { return this; }
    row() { return this; }
  }

  const noop = async () => null;
  const dependencies = {
    Bot: class FakeBot {},
    InlineKeyboard: FakeInlineKeyboard,
    pool: { query: noop },
    createClientProjectWithSession: noop,
    setProjectBusinessType: noop,
    updateProjectName: noop,
    updateClientProjectStatus: noop,
    addConversationMessage: noop,
    getIntakeSession: async userId => userId === 445566 ? session : null,
    getProjectConversation: async () => [],
    saveIntakeSession: async input => savedSessions.push(input),
    deleteIntakeSession: noop,
    approveProjectSpec: async () => { approvalCalls += 1; return { version: 1 }; },
    processIntakeTurn: noop,
    advanceFallbackIntake: () => ({ data: {}, assistantMessage: 'fallback' })
  };

  const runtime = createIntakeRuntime({ dependencies, createBot: () => fakeBot });
  const webhook = await runtime.createWebhookRuntime({ token: 'injected-test-token' });

  try {
    await handlers.get('review:approve')({
      from: { id: 445566 },
      async answerCallbackQuery(value) { alerts.push(value); },
      async reply(message) { replies.push(message); }
    });

    assert.equal(approvalCalls, 0);
    assert.equal(savedSessions.length, 1);
    assert.equal(savedSessions[0].step, 'ai_intake');
    assert.equal(savedSessions[0].data.aiFallback, undefined);
    assert.equal(savedSessions[0].data.orchestrationAnalysis, undefined);
    assert.equal(savedSessions[0].data.orchestrationPlan, undefined);
    assert.match(alerts[0].text, /لا يمكن اعتماد الطلب قبل اكتمال التحليل المركزي/);
    assert.match(replies[0], /لم نعتمد الطلب ولم نرسله للإدارة/);
  } finally {
    await webhook.stop();
  }
});
