'use strict';

const { safeErrorSummary } = require('./lib/safe-error-summary');

function safeText(value, max = 180) {
  return String(value ?? '').replace(/[\r\n\t\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

function parseApprovalArgs(value) {
  const parts = String(value || '').trim().split(/\s+/);
  if (parts.length !== 2 || !/^\d{1,20}$/.test(parts[0]) || !/^\d{1,20}$/.test(parts[1])) {
    return null;
  }
  return { projectId: parts[0], requestId: parts[1] };
}

function createProductEngineCustomApprovalTelegram({ pool, dispatcher, isAdmin, logger = console } = {}) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('A PostgreSQL query interface is required.');
  if (!dispatcher || typeof dispatcher.dispatch !== 'function') throw new TypeError('A privileged product-engine dispatcher is required.');
  if (typeof isAdmin !== 'function') throw new TypeError('An administrator authorization function is required.');

  async function showPending(ctx) {
    if (await isAdmin(ctx) !== true) return ctx.reply('⛔ غير مصرح لك.');
    if (ctx.chat?.type !== 'private' || String(ctx.chat.id) !== String(ctx.from?.id)) {
      return ctx.reply('استخدم المحادثة الخاصة مع بوت الإدارة.');
    }
    try {
      const result = await pool.query(
        "SELECT p.id AS project_id, p.name AS project_name, " +
        "r.id AS request_id, r.payload->>'title' AS title, " +
        "r.payload->>'productType' AS product_type " +
        "FROM product_engine_records r " +
        "JOIN client_projects p ON p.id = r.project_id AND p.client_id = r.client_id " +
        "WHERE r.product_key = 'custom' AND r.record_type = 'custom_project_request' " +
        "AND r.status = 'spec_submitted' ORDER BY r.created_at ASC LIMIT 20"
      );
      if (!result.rows.length) return ctx.reply('لا توجد مواصفات مخصصة بانتظار اعتماد المالك.');
      for (const row of result.rows) {
        const keyboard = {
          inline_keyboard: [[{
            text: 'اعتماد المواصفات وإنشاء مهمة ANALYST',
            callback_data: 'custom:approve:' + row.project_id + ':' + row.request_id
          }]]
        };
        await ctx.reply(
          '📋 مواصفات بانتظار الاعتماد\n' +
          'المشروع #' + safeText(row.project_id, 20) + ' — ' + safeText(row.project_name) + '\n' +
          'الطلب #' + safeText(row.request_id, 20) + '\n' +
          'الاسم: ' + safeText(row.title) + '\n' +
          'النوع: ' + safeText(row.product_type),
          { reply_markup: keyboard }
        );
      }
    } catch (error) {
      logger.error('CUSTOM APPROVAL QUEUE FAILED:', safeErrorSummary(error, 'Custom approval queue failed'));
      return ctx.reply('تعذر تحميل طلبات الموافقة. لم يتم تغيير أي مشروع.');
    }
  }

  async function approve(ctx, projectId, requestId, callback = false) {
    if (await isAdmin(ctx) !== true) {
      if (callback) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
      return ctx.reply('⛔ غير مصرح لك.');
    }
    if (ctx.chat?.type !== 'private' || String(ctx.chat.id) !== String(ctx.from?.id)) {
      if (callback) return ctx.answerCallbackQuery({ text: 'استخدم المحادثة الخاصة.' });
      return ctx.reply('استخدم المحادثة الخاصة مع بوت الإدارة.');
    }
    if (!/^\d{1,20}$/.test(String(projectId || '')) || !/^\d{1,20}$/.test(String(requestId || ''))) {
      if (callback) return ctx.answerCallbackQuery({ text: 'معرّفات الطلب غير صالحة.' });
      return ctx.reply('الصيغة: /custom-approve <projectId> <requestId>');
    }
    try {
      if (callback) await ctx.answerCallbackQuery({ text: 'جارٍ التحقق والاعتماد...' });
      const result = await dispatcher.dispatch(ctx, {
        projectId: String(projectId),
        productKey: 'custom',
        action: 'approve_specification',
        payload: { requestId: String(requestId) }
      });
      const message = '✅ تم اعتماد المواصفات للمشروع #' + projectId +
        ' وإنشاء مهمة ANALYST رقم #' + safeText(result.result?.analystJobId || result.analystJobId, 30) + '.';
      return ctx.reply(message);
    } catch (error) {
      logger.error('CUSTOM SPECIFICATION APPROVAL FAILED:', safeErrorSummary(error, 'Custom specification approval failed'));
      return ctx.reply('تعذر اعتماد المواصفات. لم يتم تجاوز التحقق أو تسجيل اعتماد غير مكتمل.');
    }
  }

  return Object.freeze({
    showPending,
    approve,
    register(bot) {
      bot.command('custom-pending', showPending);
      bot.command('custom-approve', ctx => {
        const parsed = parseApprovalArgs(ctx.match);
        if (!parsed) return ctx.reply('الصيغة: /custom-approve <projectId> <requestId>');
        return approve(ctx, parsed.projectId, parsed.requestId);
      });
      bot.callbackQuery(/^custom:approve:(\d{1,20}):(\d{1,20})$/, ctx =>
        approve(ctx, ctx.match[1], ctx.match[2], true));
      return this;
    }
  });
}

module.exports = { parseApprovalArgs, createProductEngineCustomApprovalTelegram };
