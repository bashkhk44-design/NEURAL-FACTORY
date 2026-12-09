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


test('AI intake fallback recovers through central analysis, customer approval, and the worker plan guard', async () => {
  const handlers = new Map();
  const savedSessions = [];
  const savedApprovals = [];
  const adminNotices = [];
  const replies = [];
  let session = {
    project_id: 734,
    step: 'ai_intake',
    data: { projectName: 'متجر رحلة كاملة', businessType: 'store', description: 'متجر إلكتروني' }
  };
  let fallbackTurns = 0;
  let analystTurns = 0;

  const fakeBot = {
    command() { return this; },
    callbackQuery(trigger, handler) { handlers.set(String(trigger), handler); return this; },
    on(trigger, handler) { handlers.set(String(trigger), handler); return this; },
    catch() { return this; },
    async init() {},
    async start() { throw new Error('webhook test must not start polling'); },
    async stop() {}
  };

  class FakeInlineKeyboard {
    constructor() { this.inline_keyboard = [[]]; }
    text(text, callback_data) {
      this.inline_keyboard[this.inline_keyboard.length - 1].push({ text, callback_data });
      return this;
    }
    row() {
      this.inline_keyboard.push([]);
      return this;
    }
  }

  const dependencies = {
    Bot: class FakeBot {},
    InlineKeyboard: FakeInlineKeyboard,
    pool: { query: async () => null },
    createClientProjectWithSession: async () => { throw new Error('not used'); },
    setProjectBusinessType: async () => null,
    updateProjectName: async () => null,
    updateClientProjectStatus: async () => null,
    addConversationMessage: async () => null,
    getIntakeSession: async userId => userId === 445566 ? session : null,
    getProjectConversation: async () => [],
    saveIntakeSession: async input => {
      savedSessions.push(input);
      session = { ...session, step: input.step, data: input.data };
    },
    deleteIntakeSession: async () => null,
    approveProjectSpec: async input => {
      savedApprovals.push(input);
      return { version: 5 };
    },
    processIntakeTurn: async () => {
      analystTurns += 1;
      if (analystTurns === 1) throw new Error('simulated temporary AI provider outage');
      return {
        data: {
          ...session.data,
          projectName: 'متجر رحلة كاملة',
          description: 'متجر إلكتروني مع تقارير مخصصة'
        },
        readyForReview: true,
        missingItems: [],
        assistantMessage: 'اكتمل التحليل المركزي وأصبحت المواصفات جاهزة للمراجعة.',
        orchestrationAnalysis: {
          summary: 'متجر إلكتروني مع ميزة تقارير مخصصة',
          requestedCapabilityKeys: ['product.store.browse_products', 'product.custom_ai.generate_report'],
          missingRequirements: [],
          requiresCustomBuild: true
        }
      };
    },
    advanceFallbackIntake: data => {
      fallbackTurns += 1;
      return fallbackTurns === 1
        ? {
            data: { ...data, aiFallback: true, description: 'متجر إلكتروني' },
            readyForReview: false,
            assistantMessage: 'أكمل وصف المشروع.'
          }
        : {
            data: { ...data, aiFallback: true, features: 'تقارير مخصصة' },
            readyForReview: true,
            assistantMessage: 'اكتمل جمع المعلومات الأولي.'
          };
    }
  };

  const runtime = createIntakeRuntime({ dependencies, createBot: () => fakeBot });
  const webhook = await runtime.createWebhookRuntime({
    token: 'injected-test-token',
    async notifyAdmin(notice) { adminNotices.push(notice); }
  });

  const message = handlers.get('message:text');
  const approve = handlers.get('review:approve');
  assert.equal(typeof message, 'function');
  assert.equal(typeof approve, 'function');

  const messageContext = (text, updateId) => ({
    from: { id: 445566, first_name: 'Test Client' },
    message: { text },
    update: { update_id: updateId },
    async reply(value) { replies.push(value); }
  });

  try {
    // First AI attempt fails; the intake safely falls back to deterministic questions.
    await message(messageContext('أريد متجراً إلكترونياً', 1001));
    assert.equal(session.step, 'ai_intake');
    assert.equal(session.data.aiFallback, true);
    assert.equal(session.data.orchestrationAnalysis, undefined);

    // Fallback reaches review, but approval is rejected until central analysis exists.
    await message(messageContext('أحتاج تقارير مخصصة', 1002));
    assert.equal(session.step, 'review');
    const rejectedAlerts = [];
    await approve({
      from: { id: 445566, first_name: 'Test Client' },
      async answerCallbackQuery(value) { rejectedAlerts.push(value); },
      async reply(value) { replies.push(value); }
    });
    assert.equal(savedApprovals.length, 0);
    assert.equal(session.step, 'ai_intake');
    assert.equal(session.data.aiFallback, undefined);
    assert.match(rejectedAlerts[0].text, /لا يمكن اعتماد الطلب قبل اكتمال التحليل المركزي/);

    // The safe retry runs AI ANALYST, creates a fingerprinted dry-run plan, then allows approval.
    await message(messageContext('أعد تحليل طلبي', 1003));
    assert.equal(session.step, 'review');
    assert.equal(analystTurns, 2);
    assert.equal(session.data.orchestrationPlan.mode, 'dry_run');
    assert.equal(session.data.orchestrationPlan.dispatchAllowed, false);

    const approvedAlerts = [];
    await approve({
      from: { id: 445566, first_name: 'Test Client' },
      async answerCallbackQuery(value) { approvedAlerts.push(value); },
      async reply(value) { replies.push(value); }
    });

    assert.equal(savedApprovals.length, 1);
    const approvedSpec = savedApprovals[0].spec;
    assert.equal(approvedSpec.orchestrationPlan.approvalState, 'customer_approved');
    assert.equal(approvedSpec.orchestrationPlan.route, 'existing_custom_project_pipeline');
    assert.equal(approvedSpec.orchestrationPlan.requiresCustomerApproval, false);
    assert.equal(approvedSpec.orchestrationPlan.dispatchAllowed, false);
    assert.deepEqual(approvedSpec.orchestrationPlan.sideEffects, []);
    assert.equal(
      require('../orchestration-plan-guard').requireApprovedCustomBuildPlan(
        approvedSpec.orchestrationPlan,
        'AI DESIGNER',
        createOrchestrationSpecFingerprint(approvedSpec)
      ),
      approvedSpec.orchestrationPlan
    );
    assert.equal(adminNotices.length, 1);
    assert.match(adminNotices[0].text, /تمت إضافته تلقائياً إلى طابور ANALYST/);
    assert.match(adminNotices[0].text, /رقم مهمة ANALYST: غير متوفر/);
    assert.equal(adminNotices[0].extra, undefined, 'the obsolete manual ANALYST enqueue button must not be shown');
    assert.match(replies[replies.length - 1], /تم اعتماد مواصفات مشروعك بنجاح/);
  } finally {
    await webhook.stop();
  }
});
