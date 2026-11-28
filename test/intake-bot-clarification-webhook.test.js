'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createIntakeRuntime } = require('../intake-bot');

class FakeInlineKeyboard {
  constructor() { this.rows = []; }
  text(label, callbackData) {
    this.rows.push({ label, callbackData });
    return this;
  }
  row() { return this; }
}

class FakeBot {
  constructor() {
    this.init = async () => {};
    this.commands = new Map();
    this.callbacks = [];
    this.messageHandlers = new Map();
    this.sentMessages = [];
    this.api = {
      sendMessage: async (...args) => {
        this.sentMessages.push(args);
        return { ok: true };
      }
    };
  }
  command(name, handler) { this.commands.set(name, handler); }
  callbackQuery(pattern, handler) { this.callbacks.push({ pattern, handler }); }
  on(filter, handler) { this.messageHandlers.set(filter, handler); }
  catch(handler) { this.errorHandler = handler; }
  async handleUpdate(update) {
    const message = update.message;
    if (!message) throw new Error('FakeBot only supports message updates in these tests');
    const replies = [];
    const ctx = {
      update,
      from: message.from,
      message,
      reply: async (text, extra) => { replies.push({ text, extra }); return { message_id: replies.length }; },
      answerCallbackQuery: async () => {}
    };
    const command = typeof message.text === 'string' && message.text.startsWith('/')
      ? message.text.slice(1).split(/\s+/)[0].split('@')[0]
      : null;
    if (command && this.commands.has(command)) {
      await this.commands.get(command)(ctx);
    } else if (this.messageHandlers.has('message:text') && typeof message.text === 'string') {
      await this.messageHandlers.get('message:text')(ctx);
    }
    return replies;
  }
}

function makeRuntime(overrides = {}) {
  const bot = new FakeBot();
  const calls = { answers: [], cancels: [], notices: [], deliveryFailures: [] };
  const dependencies = {
    Bot: class {},
    InlineKeyboard: FakeInlineKeyboard,
    pool: {},
    createClientProjectWithSession: async () => { throw new Error('not used'); },
    setProjectBusinessType: async () => {},
    updateProjectName: async () => {},
    updateClientProjectStatus: async () => {},
    addConversationMessage: async () => {},
    getIntakeSession: async () => null,
    getProjectConversation: async () => [],
    saveIntakeSession: async () => {},
    deleteIntakeSession: async () => {},
    approveProjectSpec: async () => {},
    processIntakeTurn: async () => ({}),
    advanceFallbackIntake: async () => ({}),
    createClientClarificationRequest: async () => ({
      requestId: 71, projectId: 31, specVersion: 5, telegramUserId: '9001',
      question: 'هل يوجد توصيل؟'
    }),
    markClientClarificationDeliveryFailed: async args => { calls.deliveryFailures.push(args); },
    getPendingClientClarification: async () => ({
      projectId: 31, requestId: 71, question: 'هل يوجد توصيل؟',
      specVersion: 5, currentSpecVersion: 5, isCurrent: true
    }),
    cancelClientClarification: async args => {
      calls.cancels.push(args);
      return { cancelled: true, projectId: 31 };
    },
    hasProcessedClientClarificationUpdate: async () => false,
    answerClientClarification: async args => {
      calls.answers.push(args);
      return {
        projectId: 31, previousVersion: 5, version: 6,
        aiJobId: 901, aiJobStatus: 'queued'
      };
    },
    ...overrides
  };
  const runtime = createIntakeRuntime({
    dependencies,
    createBot: () => bot
  });
  return { runtime, bot, calls };
}

function update(updateId, userId, text) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1900000000,
      from: { id: userId, is_bot: false, first_name: 'Customer' },
      chat: { id: userId, type: 'private' },
      text
    }
  };
}

test('Telegram webhook answer handler saves the customer reply and queues analyst notification', async () => {
  const { runtime, bot, calls } = makeRuntime();
  const notified = [];
  const webhook = await runtime.createWebhookRuntime({
    token: 'test-token',
    notifyAdmin: async message => notified.push(message)
  });
  const replies = await webhook.handleUpdate(update(7001, 9001, 'نعم، داخل المدينة'));

  assert.equal(calls.answers.length, 1);
  assert.deepEqual(calls.answers[0], {
    pool: {},
    telegramUserId: 9001,
    answer: 'نعم، داخل المدينة',
    telegramUpdateId: 7001
  });
  assert.match(replies[0].text, /الإصدار الجديد: v6/);
  assert.match(replies[0].text, /مهمة إعادة التحليل الدائمة: #901/);
  assert.equal(notified.length, 1);
  assert.match(notified[0].text, /وصل جواب العميل/);
  assert.equal(notified[0].extra.reply_markup.rows[0].callbackData, 'project:ai:31');
  await webhook.stop();
});

test('Telegram webhook rejects a replayed update before looking up an intake session', async () => {
  let sessionLookups = 0;
  const { runtime, calls } = makeRuntime({
    hasProcessedClientClarificationUpdate: async args => {
      assert.equal(args.telegramUpdateId, 7002);
      return true;
    },
    getIntakeSession: async () => { sessionLookups += 1; return null; }
  });
  const webhook = await runtime.createWebhookRuntime({ token: 'test-token' });
  const replies = await webhook.handleUpdate(update(7002, 9001, 'إجابة مكررة'));

  assert.equal(calls.answers.length, 0);
  assert.equal(sessionLookups, 0);
  assert.match(replies[0].text, /حفظها مسبقاً/);
  await webhook.stop();
});

test('Telegram webhook refuses stale clarification answers without creating a new project', async () => {
  let projectCreations = 0;
  const { runtime, calls } = makeRuntime({
    getPendingClientClarification: async () => ({
      projectId: 31, requestId: 71, question: 'هل يوجد توصيل؟',
      specVersion: 5, currentSpecVersion: 6, isCurrent: false
    }),
    createClientProjectWithSession: async () => { projectCreations += 1; }
  });
  const webhook = await runtime.createWebhookRuntime({ token: 'test-token' });
  const replies = await webhook.handleUpdate(update(7003, 9001, 'جواب قديم'));

  assert.equal(calls.answers.length, 0);
  assert.equal(projectCreations, 0);
  assert.match(replies[0].text, /انتهت صلاحية هذا السؤال/);
  await webhook.stop();
});

test('Telegram /start resumes the active analyst clarification before the old intake session', async () => {
  let sessionLookups = 0;
  const { runtime } = makeRuntime({
    getPendingClientClarification: async () => ({
      projectId: 31, requestId: 71, question: 'ما أوقات العمل؟',
      specVersion: 5, currentSpecVersion: 5, isCurrent: true
    }),
    getIntakeSession: async () => { sessionLookups += 1; return { project_id: 12, step: 'description', data: {} }; }
  });
  const webhook = await runtime.createWebhookRuntime({ token: 'test-token' });
  const replies = await webhook.handleUpdate(update(7005, 9001, '/start'));

  assert.equal(sessionLookups, 0);
  assert.match(replies[0].text, /سؤال توضيحي مفتوح للمشروع #31/);
  assert.match(replies[0].text, /ما أوقات العمل؟/);
  await webhook.stop();
});

test('Telegram /new cannot abandon an active analyst clarification', async () => {
  let projectStatusUpdates = 0;
  let sessionDeletes = 0;
  const { runtime } = makeRuntime({
    getPendingClientClarification: async () => ({
      projectId: 31, requestId: 71, question: 'ما أوقات العمل؟',
      specVersion: 5, currentSpecVersion: 5, isCurrent: true
    }),
    updateClientProjectStatus: async () => { projectStatusUpdates += 1; },
    deleteIntakeSession: async () => { sessionDeletes += 1; }
  });
  const webhook = await runtime.createWebhookRuntime({ token: 'test-token' });
  const replies = await webhook.handleUpdate(update(7006, 9001, '/new'));

  assert.equal(projectStatusUpdates, 0);
  assert.equal(sessionDeletes, 0);
  assert.match(replies[0].text, /لا يمكن بدء مشروع جديد قبل حسم السؤال التوضيحي/);
  await webhook.stop();
});

test('Telegram /cancel command cancels only the active customer clarification', async () => {
  const { runtime, calls } = makeRuntime();
  const webhook = await runtime.createWebhookRuntime({ token: 'test-token' });
  const replies = await webhook.handleUpdate(update(7004, 9001, '/cancel'));

  assert.deepEqual(calls.cancels, [{ pool: {}, telegramUserId: 9001 }]);
  assert.match(replies[0].text, /إلغاء السؤال التوضيحي للمشروع #31/);
  await webhook.stop();
});

test('admin clarification delivery creates a durable request and sends only to its owning Telegram customer', async () => {
  const { runtime, bot } = makeRuntime();
  const webhook = await runtime.createWebhookRuntime({ token: 'test-token' });
  const request = await runtime.sendProjectClarificationToClient({
    projectId: 31,
    specVersion: 5,
    questionIndex: 0,
    question: 'هل يوجد توصيل؟',
    adminTelegramId: '7001'
  });

  assert.equal(request.requestId, 71);
  assert.equal(bot.sentMessages.length, 1);
  assert.equal(bot.sentMessages[0][0], 9001);
  assert.match(bot.sentMessages[0][1], /هل يوجد توصيل؟/);
  assert.match(bot.sentMessages[0][1], /لا ترسل كلمات مرور/);
  await webhook.stop();
});

test('failed Telegram clarification delivery is marked and does not leave an active request', async () => {
  const { runtime, bot, calls } = makeRuntime();
  const webhook = await runtime.createWebhookRuntime({ token: 'test-token' });
  const original = bot.api.sendMessage;
  bot.api.sendMessage = async () => { throw new Error('Telegram unavailable SECRET_VALUE'); };
  let deliveryError;
  try {
    await runtime.sendProjectClarificationToClient({
      projectId: 31,
      specVersion: 5,
      questionIndex: 0,
      question: 'هل يوجد توصيل؟',
      adminTelegramId: '7001'
    });
  } catch (error) {
    deliveryError = error;
  }
  assert.ok(deliveryError, 'clarification delivery should fail');
  assert.match(deliveryError.message, /تعذر إرسال السؤال/);
  assert.doesNotMatch(deliveryError.message, /SECRET_VALUE|Telegram unavailable/);
  assert.equal(calls.deliveryFailures.length, 1);
  assert.equal(calls.deliveryFailures[0].requestId, 71);
  assert.equal(calls.deliveryFailures[0].reason, 'Telegram clarification delivery failed');
  bot.api.sendMessage = original;
  await webhook.stop();
});
