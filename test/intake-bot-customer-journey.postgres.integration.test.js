'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const aiIntake = require('../ai-intake');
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
      ? messageText.slice(1).split(/\s+/)[0].split('@')[0]
      : null;
    if (command && this.commands.has(command)) {
      await this.commands.get(command)(ctx);
    } else if (this.messageHandlers.has('message:text') && typeof messageText === 'string') {
      await this.messageHandlers.get('message:text')(ctx);
    }
    return replies;
  }
}

test('PostgreSQL-backed Telegram customer intake persists one-question flow and approved specification', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const projectDb = require('../project-db');
  const projectClarifications = require('../project-spec-clarifications');
  pool.options.ssl = false;
  const telegramUserId = String(700000000000 + Math.floor(Math.random() * 90000000000));
  const bot = new FakeBot();
  const adminNotifications = [];
  let projectId = null;

  const runtime = createIntakeRuntime({
    dependencies: {
      Bot: class {},
      InlineKeyboard: FakeInlineKeyboard,
      pool,
      ...projectDb,
      ...projectClarifications,
      processIntakeTurn: async ({ currentData, userMessage }) => {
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
      advanceFallbackIntake: aiIntake.advanceFallbackIntake
    },
    createBot: () => bot
  });

  const webhook = await runtime.createWebhookRuntime({
    token: 'test-token',
    notifyAdmin: async notification => { adminNotifications.push(notification); }
  });
  const from = {
    id: Number(telegramUserId),
    is_bot: false,
    first_name: 'Postgres Customer',
    username: 'postgres_customer'
  };
  const sendMessage = (updateId, text) => webhook.handleUpdate({
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1900000000,
      from,
      chat: { id: Number(telegramUserId), type: 'private' },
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

    let session = await projectDb.getIntakeSession(telegramUserId);
    projectId = Number(session.project_id);
    assert.equal(session.step, 'business_type');
    assert.equal(session.data.projectName, 'متجر الكتب');

    await sendMessage(4, 'تجاوز الاختيار').then(replies => {
      assert.match(replies[0].text, /اختيار أحد الأزرار/);
    });

    const typeSelection = await press(5, 'type:store');
    assert.equal(typeSelection.length, 1);
    assert.equal(typeSelection[0].text, 'ما أنواع الكتب التي تريد عرضها؟');

    const firstAnswer = await sendMessage(6, 'كتب وروايات');
    assert.equal(firstAnswer.length, 1);
    assert.equal(firstAnswer[0].text, 'هل تريد توصيل الطلبات للعملاء؟');
    session = await projectDb.getIntakeSession(telegramUserId);
    assert.equal(session.step, 'ai_intake');
    assert.equal(session.data.description, 'متجر كتب وروايات');

    const finalAnswer = await sendMessage(7, 'نعم');
    assert.equal(finalAnswer.length, 2);
    assert.ok(finalAnswer.some(reply => /اكتمل جمع المتطلبات بمساعدة AI ANALYST/.test(reply.text)));
    assert.ok(finalAnswer.some(reply => /راجع التفاصيل جيداً/.test(reply.text)));
    session = await projectDb.getIntakeSession(telegramUserId);
    assert.equal(session.step, 'review');

    const conversation = await projectDb.getProjectConversation(telegramUserId, projectId);
    assert.ok(conversation.some(row => row.role === 'client' && row.content === 'كتب وروايات'));
    assert.ok(conversation.some(row => row.role === 'assistant' && row.content === 'ما أنواع الكتب التي تريد عرضها؟'));

    await press(8, 'review:approve');
    assert.equal(adminNotifications.length, 1);

    const approved = await pool.query(
      'SELECT p.status, s.version, s.status AS spec_status, s.spec FROM client_projects p JOIN project_specs s ON s.project_id = p.id WHERE p.id = $1',
      [projectId]
    );
    assert.equal(approved.rowCount, 1);
    assert.equal(approved.rows[0].status, 'spec_approved');
    assert.equal(approved.rows[0].version, 1);
    assert.equal(approved.rows[0].spec_status, 'approved');
    assert.equal(approved.rows[0].spec.description, 'متجر كتب وروايات');
    assert.equal(await projectDb.getIntakeSession(telegramUserId), null);
  } finally {
    await webhook.stop();
    await pool.query('DELETE FROM clients WHERE telegram_user_id = $1', [telegramUserId]);
  }
});
