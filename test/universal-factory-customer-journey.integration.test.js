'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createIntakeRuntime } = require('../intake-bot');
const { createOrchestrationSpecFingerprint } = require('../approved-orchestration-plan');

test('customer journey runs intake, one clarification turn, review, approval, and fingerprint-bound dry-run planning', async () => {
  const commands = new Map();
  const callbacks = new Map();
  const events = new Map();
  const replies = [];
  const savedApprovals = [];
  const conversation = [];
  let processCalls = 0;
  let session = {
    project_id: 9401,
    step: 'ai_intake',
    data: {
      projectName: 'متجر الرحلة الكاملة',
      businessType: 'store',
      platform: 'telegram',
      description: 'متجر إلكتروني لعرض المنتجات'
    }
  };

  const fakeBot = {
    command(name, handler) { commands.set(name, handler); return this; },
    callbackQuery(trigger, handler) { callbacks.set(String(trigger), handler); return this; },
    on(event, handler) { events.set(event, handler); return this; },
    catch() { return this; },
    async init() {},
    async start() { throw new Error('webhook test must not start polling'); },
    async stop() {}
  };

  class FakeInlineKeyboard {
    text() { return this; }
    row() { return this; }
  }

  const dependencies = {
    Bot: class FakeBot {},
    InlineKeyboard: FakeInlineKeyboard,
    pool: { query: async () => ({ rows: [] }) },
    createClientProjectWithSession: async () => ({ created: false, session }),
    setProjectBusinessType: async () => null,
    updateProjectName: async () => null,
    updateClientProjectStatus: async () => null,
    addConversationMessage: async input => conversation.push(input),
    getIntakeSession: async userId => userId === 445566 ? session : null,
    getProjectConversation: async () => conversation,
    saveIntakeSession: async input => {
      session = { ...session, step: input.step, data: input.data };
    },
    deleteIntakeSession: async () => { session = null; },
    approveProjectSpec: async input => {
      savedApprovals.push(input);
      return { version: 5 };
    },
    processIntakeTurn: async () => {
      processCalls += 1;
      if (processCalls === 1) {
        return {
          data: {
            ...session.data,
            description: 'متجر إلكتروني لعرض المنتجات واستقبال الطلبات'
          },
          assistantMessage: 'كيف تريد أن يستقبل العميل قائمة المنتجات؟',
          readyForReview: false,
          missingItems: ['تحديد رحلة العميل'],
          orchestrationAnalysis: {
            summary: 'متجر إلكتروني',
            requestedCapabilityKeys: ['product.custom_ai.generate_report'],
            missingRequirements: ['تحديد رحلة العميل'],
            requiresCustomBuild: true
          }
        };
      }

      assert.equal(processCalls, 2);
      return {
        data: {
          ...session.data,
          description: 'متجر إلكتروني لعرض المنتجات واستقبال الطلبات',
          features: 'عرض المنتجات واستقبال الطلبات',
          buttons: 'قائمة المنتجات ثم اختيار المنتج وإرسال الطلب',
          payments: 'لا يوجد',
          languagesDesign: 'العربية',
          extra: 'لا يوجد'
        },
        assistantMessage: 'اكتمل جمع المتطلبات ويمكنك مراجعة المواصفات.',
        readyForReview: true,
        missingItems: [],
        orchestrationAnalysis: {
          summary: 'متجر إلكتروني لعرض المنتجات واستقبال الطلبات',
          requestedCapabilityKeys: ['product.custom_ai.generate_report'],
          missingRequirements: [],
          requiresCustomBuild: true
        }
      };
    },
    advanceFallbackIntake: () => {
      throw new Error('Fallback must not be used in this journey');
    }
  };

  const runtime = createIntakeRuntime({ dependencies, createBot: () => fakeBot });
  const webhook = await runtime.createWebhookRuntime({ token: 'injected-test-token' });

  try {
    const start = commands.get('start');
    const onText = events.get('message:text');
    const approve = callbacks.get('review:approve');
    assert.equal(typeof start, 'function');
    assert.equal(typeof onText, 'function');
    assert.equal(typeof approve, 'function');

    const startContext = {
      from: { id: 445566, first_name: 'Test' },
      update: { update_id: 7001 },
      async reply(message) { replies.push(message); }
    };

    await start(startContext);
    assert.equal(processCalls, 1, 'the first intake turn should ask one clarification question');
    assert.equal(session.step, 'ai_intake');
    const clarification = 'كيف تريد أن يستقبل العميل قائمة المنتجات؟';
    assert.equal(replies.filter(message => message === clarification).length, 1);
    assert.equal((clarification.match(/؟/g) || []).length, 1);

    await onText({
      ...startContext,
      message: { text: 'يعرض قائمة المنتجات، ثم يختار العميل المنتج ويرسل الطلب.' },
      update: { update_id: 7002 },
      async reply(message) { replies.push(message); }
    });

    assert.equal(processCalls, 2, 'one customer answer should produce exactly one follow-up analyst turn');
    assert.equal(session.step, 'review');
    assert.equal(session.data.aiIntakeMissing.length, 0);
    assert.equal(session.data.orchestrationPlan.dispatchAllowed, false);
    assert.ok(replies.some(message => /خطة التشغيل التجريبية/.test(message)));
    assert.ok(replies.some(message => /التنفيذ والإرسال الخارجي: متوقفان/.test(message)));
    assert.match(session.data.orchestrationPlan.sourceFingerprint, /^[a-f0-9]{64}$/);
    assert.equal(
      session.data.orchestrationPlan.sourceFingerprint,
      createOrchestrationSpecFingerprint(session.data),
      'the plan shown for review must be fingerprinted before customer approval'
    );

    await approve({
      from: { id: 445566, first_name: 'Test' },
      update: { update_id: 7003 },
      async answerCallbackQuery() {},
      async reply(message) { replies.push(message); }
    });

    assert.equal(savedApprovals.length, 1);
    assert.equal(savedApprovals[0].projectId, 9401);
    const approvedSpec = savedApprovals[0].spec;
    const plan = approvedSpec.orchestrationPlan;

    assert.equal(plan.mode, 'dry_run');
    assert.equal(plan.route, 'existing_custom_project_pipeline');
    assert.equal(plan.approvalState, 'customer_approved');
    assert.equal(plan.requiresCustomerApproval, false);
    assert.equal(plan.dispatchAllowed, false);
    assert.deepEqual(plan.sideEffects, []);
    assert.deepEqual(plan.missingRequirements, []);
    assert.match(plan.sourceFingerprint, /^[a-f0-9]{64}$/);
    assert.equal(
      plan.sourceFingerprint,
      createOrchestrationSpecFingerprint(approvedSpec),
      'the approved plan fingerprint must match the exact persisted specification'
    );

    const changedSpec = { ...approvedSpec, features: 'مواصفات مختلفة بعد الموافقة' };
    assert.notEqual(
      plan.sourceFingerprint,
      createOrchestrationSpecFingerprint(changedSpec),
      'a changed specification must not reuse the previous approved plan'
    );
    assert.ok(replies.some(message => /تم اعتماد مواصفات مشروعك بنجاح/.test(message)));

    // A later edit must invalidate the plan the customer previously reviewed.
    session = {
      project_id: 9401,
      step: 'review',
      data: { ...approvedSpec, features: 'تعديل بعد المراجعة' }
    };
    await approve({
      from: { id: 445566, first_name: 'Test' },
      update: { update_id: 7004 },
      async answerCallbackQuery() {},
      async reply(message) { replies.push(message); }
    });
    assert.equal(savedApprovals.length, 1, 'a stale reviewed plan must not be approved again');
    assert.equal(session.step, 'ai_intake');
    assert.ok(replies.some(message => /لم نعتمد الطلب ولم نرسله للإدارة/.test(message)));
  } finally {
    await webhook.stop();
  }
});
