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
    this.commands = new Map();
    this.callbacks = [];
    this.messageHandlers = new Map();
    this.api = { sendMessage: async () => ({ ok: true }) };
  }
  async init() {}
  command(name, handler) { this.commands.set(name, handler); }
  callbackQuery(pattern, handler) { this.callbacks.push({ pattern, handler }); }
  on(filter, handler) { this.messageHandlers.set(filter, handler); }
  catch() {}
  async handleUpdate(update) {
    const replies = [];
    const from = update.message?.from || update.callback_query?.from;
    const ctx = {
      update,
      from,
      message: update.message,
      match: null,
      reply: async (text, extra) => { replies.push({ text, extra }); return { message_id: replies.length }; },
      answerCallbackQuery: async () => {}
    };

    if (update.callback_query) {
      const data = update.callback_query.data;
      const registration = this.callbacks.find(({ pattern }) => {
        if (typeof pattern === 'string') return pattern === data;
        pattern.lastIndex = 0;
        return pattern.test(data);
      });
      if (!registration) throw new Error('No callback handler for ' + data);
      if (registration.pattern instanceof RegExp) {
        registration.pattern.lastIndex = 0;
        ctx.match = registration.pattern.exec(data);
      }
      await registration.handler(ctx);
      return replies;
    }

    const messageText = update.message?.text;
    const command = typeof messageText === 'string' && messageText.startsWith('/')
      ? messageText.slice(1).split(/\\s+/)[0].split('@')[0]
      : null;
    if (command && this.commands.has(command)) {
      await this.commands.get(command)(ctx);
    } else if (this.messageHandlers.has('message:text') && typeof messageText === 'string') {
      await this.messageHandlers.get('message:text')(ctx);
    }
    return replies;
  }
}

test('customer Telegram intake asks one question at a time, persists answers, and requires explicit approval', async () => {
  const bot = new FakeBot();
  const telegramUserId = 9001;
  let session = null;
  const calls = { turns: [], savedMessages: [], approvals: [], businessTypes: [], sessions: [] };
  const adminNotifications = [];

  const dependencies = {
    Bot: class {},
    InlineKeyboard: FakeInlineKeyboard,
    pool: {},
    createClientProjectWithSession: async ({ telegramUserId: ownerId, name }) => {
      assert.equal(ownerId, telegramUserId);
      session = {
        project_id: 31,
        step: 'business_type',
        data: { projectName: name, platform: 'telegram' }
      };
      return { created: true, session };
    },
    setProjectBusinessType: async input => { calls.businessTypes.push(input); },
    updateProjectName: async () => {},
    updateClientProjectStatus: async () => {},
    addConversationMessage: async input => { calls.savedMessages.push(input); },
    getIntakeSession: async userId => userId === telegramUserId ? session : null,
    getProjectConversation: async () => [],
    saveIntakeSession: async input => {
      session = { project_id: input.projectId, step: input.step, data: input.data };
      calls.sessions.push(structuredClone(session));
      return session;
    },
    deleteIntakeSession: async () => { session = null; },
    approveProjectSpec: async input => {
      calls.approvals.push(input);
      return { version: 1 };
    },
    processIntakeTurn: async ({ currentData, userMessage }) => {
      calls.turns.push(userMessage);
      if (!userMessage) {
        return {
          data: { ...currentData },
          assistantMessage: 'ما أنواع الكتب التي تريد عرضها؟',
          missingItems: ['تحديد أنواع الكتب'],
          readyForReview: false
        };
      }
      if (userMessage === 'كتب وروايات') {
        return {
          data: { ...currentData, description: 'متجر كتب وروايات' },
          assistantMessage: 'هل تريد توصيل الطلبات للعملاء؟',
          missingItems: ['تحديد طريقة التوصيل'],
          readyForReview: false
        };
      }
      return {
        data: {
          ...currentData,
          features: 'عرض الكتب والبحث عنها',
          buttons: 'تصفح الكتب، اطلب الآن',
          payments: 'تحويل يدوي',
          languagesDesign: 'العربية',
          extra: 'لا يوجد'
        },
        assistantMessage: 'اكتملت المعلومات الأساسية.',
        missingItems: [],
        readyForReview: true
      };
    },
    advanceFallbackIntake: async () => { throw new Error('fallback must not run'); },
    getPendingClientClarification: async () => null
  };

  const runtime = createIntakeRuntime({
    dependencies,
    createBot: () => bot
  });
  const webhook = await runtime.createWebhookRuntime({
    token: 'test-token',
    notifyAdmin: async notification => { adminNotifications.push(notification); }
  });

  const from = { id: telegramUserId, is_bot: false, first_name: 'Customer', username: 'customer' };
  const sendMessage = (updateId, text) => webhook.handleUpdate({
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1900000000,
      from,
      chat: { id: telegramUserId, type: 'private' },
      text
    }
  });
  const press = (updateId, data) => webhook.handleUpdate({
    update_id: updateId,
    callback_query: { id: 'callback-' + updateId, from, data }
  });

  try {
    await sendMessage(1, '/start');
    await press(2, 'start:new');
    await sendMessage(3, 'متجر الكتب');
    assert.equal(session.step, 'business_type');
    assert.match((await sendMessage(4, 'تجاوز الاختيار'))[0].text, /اختيار أحد الأزرار/);

    await press(5, 'type:store');
    assert.equal(session.step, 'ai_intake');
    assert.equal(calls.turns.length, 1);
    assert.equal(calls.turns[0], '');
    assert.equal((await Promise.resolve('ما أنواع الكتب التي تريد عرضها؟')), 'ما أنواع الكتب التي تريد عرضها؟');

    const firstAnswer = await sendMessage(6, 'كتب وروايات');
    assert.equal(firstAnswer.length, 1);
    assert.equal(firstAnswer[0].text, 'هل تريد توصيل الطلبات للعملاء؟');
    assert.equal(session.step, 'ai_intake');
    assert.deepEqual(calls.turns, ['', 'كتب وروايات']);

    const finalAnswer = await sendMessage(7, 'نعم');
    assert.equal(session.step, 'review');
    assert.equal(calls.turns.length, 3);
    assert.ok(finalAnswer.some(reply => /اكتمل جمع المتطلبات بمساعدة AI ANALYST/.test(reply.text)));
    assert.ok(finalAnswer.some(reply => /راجع التفاصيل جيداً/.test(reply.text)));
    assert.equal(finalAnswer.at(-1).extra.reply_markup.rows[0].callbackData, 'review:approve');

    await press(8, 'review:approve');
    assert.equal(calls.approvals.length, 1);
    assert.equal(calls.approvals[0].telegramUserId, telegramUserId);
    assert.equal(calls.approvals[0].projectId, 31);
    assert.equal(calls.approvals[0].spec.description, 'متجر كتب وروايات');
    assert.equal(adminNotifications.length, 1);
    assert.match(adminNotifications[0].text, /نسخة المواصفات المعتمدة: 1/);
  } finally {
    await webhook.stop();
  }
});
