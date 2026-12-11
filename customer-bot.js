'use strict';

const { Bot } = require('grammy');
const { safeErrorSummary } = require('./lib/safe-error-summary');
const { createTelegramCorrelationId, getTelegramCorrelationId } = require('./lib/telegram-correlation-id');
const { listProductEngines, getProductEngine } = require('./product-engine-registry');
const { isProductEngineRuntimeReady } = require('./product-engine-readiness');
const { isProductEngineCapabilityReady } = require('./product-engine-capability-readiness');
const { getConversationActionSchema } = require('./product-engine-conversation-schemas');

function isCustomerEngineReady(engine, action = null) {
  return isProductEngineRuntimeReady(engine) ||
    (action !== null && isProductEngineCapabilityReady(engine, action));
}

function formatCustomerProductMenu(engines = listProductEngines(), adapterReadiness = []) {
  if (!Array.isArray(engines)) throw new TypeError('Product engine list must be an array.');
  if (!Array.isArray(adapterReadiness)) throw new TypeError('Product engine readiness must be an array.');
  const readinessByKey = new Map(adapterReadiness.map(item => [item.productKey, item]));
  const active = engines.map(engine => {
    const live = readinessByKey.get(engine.productKey);
    const adapterReadiness = live?.adapterReadiness || live || engine.adapterReadiness;
    return {
      ...engine,
      adapterReadiness,
      unresolvedIntegrations: live?.unresolvedIntegrations ||
        (Array.isArray(adapterReadiness?.missing) ? [...adapterReadiness.missing] : engine.unresolvedIntegrations),
      capabilityReadiness: live?.capabilities || live?.capabilityReadiness || engine.capabilityReadiness
    };
  }).filter(engine => isCustomerEngineReady(engine) ||
    (Array.isArray(engine.customerActions) ? engine.customerActions : [])
      .some(action => isCustomerEngineReady(engine, action)));
  if (!active.length) {
    return '🧩 خدمات هذا البوت قيد الإعداد حالياً.\n' +
      'لن تظهر أي خدمة قبل اكتمال تكاملاتها واختبارها واعتمادها.';
  }
  return '🧩 الخدمات المتاحة حالياً:\n\n' +
    active.map((engine, index) => (index + 1) + '. ' + engine.displayName).join('\n');
}

function conversationScope(record, ctx) {
  const telegramUserId = ctx?.from?.id;
  if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0 ||
      ctx?.chat?.type !== 'private' || ctx.chat.id !== telegramUserId) {
    throw new Error('المحادثات متاحة فقط ضمن المحادثة الخاصة مع صاحب الطلب.');
  }
  return {
    botId: String(record.id),
    projectId: String(record.project_id),
    clientId: String(record.client_id),
    telegramUserId: String(telegramUserId)
  };
}

function formatPrompt(prompt) {
  if (!prompt) return 'تعذر متابعة الطلب. أرسل /cancel ثم ابدأ من جديد.';
  if (prompt.type === 'question') {
    const labels = {
      query: 'ما الذي تبحث عنه؟',
      productId: 'أدخل رمز المنتج الذي تريد إضافته أو حذفه من السلة.',
      quantity: 'كم قطعة تريد؟ أدخل عدداً من 1 إلى 99.',
      territory: 'ما الدولة أو المنطقة المطلوبة؟',
      accountId: 'أدخل رقم الحساب المطلوب.',
      description: 'اشرح الخدمة المطلوبة.',
      from: 'أدخل وقت البداية بصيغة ISO 8601 مع المنطقة الزمنية.',
      to: 'أدخل وقت النهاية بصيغة ISO 8601 مع المنطقة الزمنية.',
      customerNote: 'أضف ملاحظة (أو أرسل تخطي).',
      fulfillment: 'اختر طريقة الاستلام: pickup أو dine_in.',
      note: 'أضف ملاحظة (أو أرسل تخطي).'
    };
    return labels[prompt.field] || ('أرسل قيمة الحقل: ' + prompt.field);
  }
  if (prompt.type === 'confirmation') return 'هل تؤكد تنفيذ هذا الإجراء؟ أرسل «تأكيد» للموافقة أو /cancel للإلغاء.';
  if (prompt.type === 'submitted') return 'تم تسجيل طلبك في طابور التنفيذ.';
  if (prompt.type === 'in_progress') return 'لديك محادثة طلب نشطة بالفعل. أكمل الإجابة السابقة أو أرسل /cancel.';
  return 'تعذر متابعة الطلب.';
}

function correlationIdFor(record, ctx) {
  const updateId = ctx?.update?.update_id;
  if (!Number.isSafeInteger(updateId) || updateId < 0) return undefined;
  const expected = createTelegramCorrelationId({ botId: record.id, updateId });
  const attached = getTelegramCorrelationId(ctx.update);
  if (attached !== undefined && attached !== expected) {
    throw new TypeError('Telegram update correlation context does not match its identity');
  }
  return attached || expected;
}

function registerCustomerBotHandlers(clientBot, record, {
  propagateErrors = false,
  productEngineTelegramRuntime = null,
  // Trusted dependency-injection seam for isolated acceptance tests. Production
  // callers use the canonical registry unless they explicitly supply a resolver.
  resolveCustomerEngine = getProductEngine,
  resolveCustomerEngineReadiness = null
} = {}) {
  const conversations = productEngineTelegramRuntime?.conversations;
  const service = productEngineTelegramRuntime?.service;

  clientBot.command('start', async ctx => {
    await ctx.reply('أهلاً بك في ' + record.name + '\n\nاستخدم /products لعرض الخدمات و/help للمساعدة.');
  });
  clientBot.command('help', async ctx => {
    await ctx.reply('مساعدة ' + record.name + '\n/products — الخدمات المتاحة\n/engine <product> <action> — بدء طلب\n/confirm <orderId> — تأكيد طلب متجر\n/pay <orderId> — متابعة دفع طلب متجر\n/track <orderId> — متابعة حالة الطلب\n/cancel-order <orderId> — طلب إلغاء طلب متجر\n/cancel — إلغاء المحادثة الحالية\n/media-details <itemId> — عرض تفاصيل عنصر وسائط\n/media-access <itemId> — طلب الوصول إلى عنصر وسائط من نتائج البحث');
  });
  clientBot.command('products', async ctx => {
    await ctx.reply(formatCustomerProductMenu(
      listProductEngines(),
      service?.engineReadiness || []
    ));
  });

  clientBot.command('engine', async ctx => {
    if (!conversations || !service) {
      await ctx.reply('نظام الطلبات غير متصل حالياً.');
      return;
    }
    const parts = String(ctx.match || '').trim().split(/\s+/);
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      await ctx.reply('الصيغة: /engine <product> <action>');
      return;
    }
    const [productKey, action] = parts;
    const engine = resolveCustomerEngine(productKey);
    const liveReadiness = resolveCustomerEngineReadiness
      ? resolveCustomerEngineReadiness(productKey)
      : service.engineReadiness?.find(item => item.productKey === productKey);
    if (!engine || !isCustomerEngineReady({
      ...engine,
      adapterReadiness: liveReadiness?.adapterReadiness || liveReadiness,
      unresolvedIntegrations: liveReadiness?.unresolvedIntegrations || liveReadiness?.missing || [],
      capabilityReadiness: liveReadiness?.capabilities || liveReadiness?.capabilityReadiness
    }, action)) {
      await ctx.reply('هذا المحرك غير جاهز للتشغيل حالياً.');
      return;
    }
    const scope = conversationScope(record, ctx);
    const result = await conversations.start({
      scope, productKey, action,
      correlationId: correlationIdFor(record, ctx),
      updateId: String(ctx.update.update_id),
      updatePayload: ctx.update
    });
    await ctx.reply(formatPrompt(result.prompt));
  });

  clientBot.command('media-details', async ctx => {
    if (!conversations || !service) {
      await ctx.reply('نظام الوسائط غير متصل حالياً.');
      return;
    }
    const itemId = String(ctx.match || '').trim();
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(itemId)) {
      await ctx.reply('الصيغة: /media-details <itemId> — استخدم الرمز الظاهر بجانب العنصر في نتائج البحث.');
      return;
    }
    const media = resolveCustomerEngine('media');
    const liveReadiness = service.engineReadiness?.find(item => item.productKey === 'media');
    if (!media || !isCustomerEngineReady({
      ...media,
      adapterReadiness: liveReadiness?.adapterReadiness || liveReadiness,
      unresolvedIntegrations: liveReadiness?.unresolvedIntegrations || liveReadiness?.missing || []
    })) {
      await ctx.reply('محرك الوسائط غير جاهز لعرض التفاصيل حالياً.');
      return;
    }
    const scope = conversationScope(record, ctx);
    const result = await conversations.start({
      scope,
      productKey: 'media',
      action: 'view_details',
      allowContextual: true,
      serverContext: { itemId },
      correlationId: correlationIdFor(record, ctx),
      updateId: String(ctx.update.update_id),
      updatePayload: ctx.update
    });
    await ctx.reply(formatPrompt(result.prompt));
  });

  clientBot.command('media-access', async ctx => {
    if (!conversations || !service) {
      await ctx.reply('نظام الوسائط غير متصل حالياً.');
      return;
    }
    const itemId = String(ctx.match || '').trim();
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(itemId)) {
      await ctx.reply('الصيغة: /media-access <itemId> — استخدم الرمز الظاهر بجانب العنصر في نتائج البحث.');
      return;
    }
    const media = resolveCustomerEngine('media');
    const liveReadiness = service.engineReadiness?.find(item => item.productKey === 'media');
    if (!media || !isCustomerEngineReady({
      ...media,
      adapterReadiness: liveReadiness?.adapterReadiness || liveReadiness,
      unresolvedIntegrations: liveReadiness?.unresolvedIntegrations || liveReadiness?.missing || []
    })) {
      await ctx.reply('محرك الوسائط غير جاهز لطلب الوصول حالياً.');
      return;
    }
    const scope = conversationScope(record, ctx);
    const result = await conversations.start({
      scope,
      productKey: 'media',
      action: 'request_access',
      allowContextual: true,
      serverContext: { itemId },
      correlationId: correlationIdFor(record, ctx),
      updateId: String(ctx.update.update_id),
      updatePayload: ctx.update
    });
    await ctx.reply(formatPrompt(result.prompt));
  });

  async function startStoreOrderAction(ctx, action) {
    if (!conversations || !service) {
      await ctx.reply('نظام الطلبات غير متصل حالياً.');
      return;
    }
    const orderId = String(ctx.match || '').trim();
    if (!/^\d{1,20}$/.test(orderId)) {
      await ctx.reply('أدخل رقم الطلب الصحيح بعد الأمر.');
      return;
    }
    const store = getProductEngine('store');
    const liveReadiness = service.engineReadiness?.find(item => item.productKey === 'store');
    if (!store || !isCustomerEngineReady({
      ...store,
      adapterReadiness: liveReadiness,
      unresolvedIntegrations: liveReadiness?.missing || []
    })) {
      await ctx.reply('خدمة المتجر غير جاهزة حالياً.');
      return;
    }
    const scope = conversationScope(record, ctx);
    const result = await conversations.start({
      scope,
      productKey: 'store',
      action,
      allowContextual: true,
      serverContext: { orderId },
      correlationId: correlationIdFor(record, ctx),
      updateId: String(ctx.update.update_id),
      updatePayload: ctx.update
    });
    await ctx.reply(formatPrompt(result.prompt));
  }

  clientBot.command('confirm', async ctx => {
    await startStoreOrderAction(ctx, 'confirm_checkout');
  });

  clientBot.command('track', async ctx => {
    await startStoreOrderAction(ctx, 'track_order');
  });

  clientBot.command('cancel-order', async ctx => {
    await startStoreOrderAction(ctx, 'cancel_order');
  });

  clientBot.command('pay', async ctx => {
    if (!conversations || !service) {
      await ctx.reply('نظام الطلبات غير متصل حالياً.');
      return;
    }
    const orderId = String(ctx.match || '').trim();
    if (!/^\d{1,20}$/.test(orderId)) {
      await ctx.reply('الصيغة: /pay <orderId> — استخدم رقم الطلب الذي وصلك من البوت.');
      return;
    }
    const store = getProductEngine('store');
    if (!store || !isCustomerEngineReady({
      ...store,
      adapterReadiness: service.engineReadiness?.find(item => item.productKey === 'store')
    })) {
      await ctx.reply('خدمة المتجر غير جاهزة للدفع حالياً.');
      return;
    }
    const scope = conversationScope(record, ctx);
    const result = await conversations.start({
      scope,
      productKey: 'store',
      action: 'create_payment',
      allowContextual: true,
      serverContext: { orderId },
      correlationId: correlationIdFor(record, ctx),
      updateId: String(ctx.update.update_id),
      updatePayload: ctx.update
    });
    await ctx.reply(formatPrompt(result.prompt));
  });

  clientBot.command('cancel', async ctx => {
    if (!conversations) {
      await ctx.reply('لا توجد محادثة طلب متاحة حالياً.');
      return;
    }
    const scope = conversationScope(record, ctx);
    await conversations.cancel({
      scope,
      correlationId: correlationIdFor(record, ctx),
      updateId: String(ctx.update.update_id),
      updatePayload: ctx.update
    });
    await ctx.reply('تم إلغاء الطلب الحالي.');
  });

  if (typeof clientBot.on === 'function') {
    clientBot.on('message:text', async ctx => {
      if (!conversations || /^\//.test(ctx.message.text.trim())) return;
      const scope = conversationScope(record, ctx);
      const session = await productEngineTelegramRuntime.conversationRepository?.getSession(scope);
      if (!session || session.status !== 'active') return;
      const update = {
        scope,
        correlationId: correlationIdFor(record, ctx),
      updateId: String(ctx.update.update_id),
        updatePayload: ctx.update
      };
      const sessionState = session.state && typeof session.state === 'object' ? session.state : {};
      const schema = getConversationActionSchema(sessionState.productKey, sessionState.action);
      const confirmationField = schema?.fields.find(field => field.source === 'confirmation');
      const isConfirmationStep = Boolean(confirmationField && session.step_key === confirmationField.name);
      const result = ctx.message.text.trim() === 'تأكيد' && isConfirmationStep
        ? await conversations.confirm(update)
        : await conversations.answer({
            ...update,
            value: ctx.message.text.trim() === 'تخطي' ? null : ctx.message.text
          });
      await ctx.reply(formatPrompt(result.prompt));
    });
  }

  clientBot.catch(err => {
    console.error('CUSTOMER BOT ' + record.id + ' UPDATE ERROR:', safeErrorSummary(err, 'Customer bot update failed'));
    if (propagateErrors) throw err;
  });
  return clientBot;
}

function createCustomerBot(record, token, options = {}) {
  const clientBot = new Bot(token, { client: { timeoutSeconds: 45 } });
  return registerCustomerBotHandlers(clientBot, record, options);
}

module.exports = {
  createCustomerBot,
  registerCustomerBotHandlers,
  formatCustomerProductMenu,
  isCustomerEngineReady,
  conversationScope,
  formatPrompt
};
