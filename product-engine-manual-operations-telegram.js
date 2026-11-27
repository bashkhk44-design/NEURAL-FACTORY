'use strict';

const { safeErrorSummary } = require('./lib/safe-error-summary');

function safeCell(value, max = 120) {
  return String(value ?? '').replace(/[\r\n\t\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

function parseOperationArgs(value) {
  const parts = String(value || '').trim().split(/\s+/);
  if (parts.length < 3 || !/^\d{1,20}$/.test(parts[0]) || !/^[1-9]\d{0,18}$/.test(parts[1])) {
    return null;
  }
  const evidence = parts.slice(2).join(' ').trim();
  if (!evidence || evidence.length > 500) return null;
  return { projectId: parts[0], recordId: parts[1], evidence };
}

function createProductEngineManualOperationsTelegram({ pool, service, isAdmin, logger = console } = {}) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('A PostgreSQL query interface is required.');
  if (typeof isAdmin !== 'function') throw new TypeError('An administrator authorization function is required.');

  async function resolveProjectContext(projectId, actorTelegramUserId) {
    const result = await pool.query(`
      SELECT p.id AS project_id, p.client_id, c.telegram_user_id
      FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      WHERE p.id = $1
      LIMIT 1
    `, [projectId]);
    if (result.rowCount !== 1 || !Array.isArray(result.rows) || result.rows.length !== 1 ||
        !/^\d+$/.test(String(result.rows[0].project_id || '')) ||
        !/^\d+$/.test(String(result.rows[0].client_id || '')) ||
        !/^\d+$/.test(String(result.rows[0].telegram_user_id || ''))) {
      throw new Error('المشروع غير موجود أو لا يمكن التحقق من مالكه.');
    }
    return Object.freeze({
      tenant: Object.freeze({
        clientId: String(result.rows[0].client_id),
        telegramUserId: String(result.rows[0].telegram_user_id)
      }),
      actor: Object.freeze({ telegramUserId: String(actorTelegramUserId) }),
      project: Object.freeze({ id: String(result.rows[0].project_id) })
    });
  }

  async function showPending(ctx) {
    if (await isAdmin(ctx) !== true) return ctx.reply('⛔ غير مصرح لك.');
    if (!service?.topupsCatalog || !service?.manualPaymentCatalog) {
      return ctx.reply('خدمة العمليات اليدوية غير متصلة حالياً.');
    }
    try {
      const [topups, refunds, payments] = await Promise.all([
        pool.query(`
          SELECT p.id AS project_id, p.name AS project_name,
            w.request_record_id AS request_id,
            r.payload->>'offerId' AS offer_id,
            r.payload->>'accountId' AS account_id,
            q.quote->>'amountMinor' AS amount_minor,
            q.quote->>'currency' AS currency
          FROM topup_work_items w
          JOIN product_engine_records r
            ON r.id = w.request_record_id AND r.project_id = w.project_id AND r.client_id = w.client_id
          JOIN topup_quotes q
            ON q.project_id = w.project_id AND q.client_id = w.client_id
            AND q.idempotency_key = w.idempotency_key
          JOIN client_projects p ON p.id = w.project_id AND p.client_id = w.client_id
          WHERE w.status = 'pending'
          ORDER BY w.created_at ASC
          LIMIT 20
        `),
        pool.query(`
          SELECT p.id AS project_id, p.name AS project_name,
            w.request_record_id AS request_id,
            r.payload->>'offerId' AS offer_id,
            r.payload->>'accountId' AS account_id,
            w.provider_reference
          FROM topup_work_items w
          JOIN product_engine_records r
            ON r.id = w.request_record_id AND r.project_id = w.project_id AND r.client_id = w.client_id
          JOIN client_projects p ON p.id = w.project_id AND p.client_id = w.client_id
          WHERE w.status = 'fulfilled' AND w.refund_status = 'pending'
          ORDER BY w.updated_at ASC
          LIMIT 20
        `),
        pool.query(`
          SELECT p.id AS project_id, p.name AS project_name,
            r.id AS payment_id, r.payload->>'description' AS description,
            r.payload->>'amountMinor' AS amount_minor,
            r.payload->>'currency' AS currency
          FROM manual_payment_intents m
          JOIN product_engine_records r
            ON r.id = m.payment_record_id AND r.project_id = m.project_id AND r.client_id = m.client_id
          JOIN client_projects p ON p.id = m.project_id AND p.client_id = m.client_id
          WHERE m.status = 'pending'
          ORDER BY m.created_at ASC
          LIMIT 20
        `)
      ]);
      const lines = ['🧾 العمليات اليدوية المعلّقة', ''];
      lines.push('📲 طلبات الشحن:');
      if (!topups.rows.length) lines.push('لا توجد طلبات شحن معلّقة.');
      for (const row of topups.rows) {
        lines.push(
          'المشروع #' + safeCell(row.project_id, 20) + ' — ' + safeCell(row.project_name),
          'طلب #' + safeCell(row.request_id, 20) + ' | العرض: ' + safeCell(row.offer_id, 80),
          'الحساب: ' + safeCell(row.account_id, 100) + ' | القيمة المعتمدة: ' +
            safeCell(row.amount_minor, 30) + ' ' + safeCell(row.currency, 3),
          '/topup-complete ' + safeCell(row.project_id, 20) + ' ' + safeCell(row.request_id, 20) + ' <مرجع التنفيذ>',
          '/topup-fail ' + safeCell(row.project_id, 20) + ' ' + safeCell(row.request_id, 20) + ' <سبب الفشل>'
        );
      }
      lines.push('', '💸 طلبات استرداد الشحن:');
      if (!refunds.rows.length) lines.push('لا توجد طلبات استرداد معلّقة.');
      for (const row of refunds.rows) {
        lines.push(
          'المشروع #' + safeCell(row.project_id, 20) + ' — ' + safeCell(row.project_name),
          'طلب #' + safeCell(row.request_id, 20) + ' | العرض: ' + safeCell(row.offer_id, 80),
          'الحساب: ' + safeCell(row.account_id, 100),
          '/topup-refund-complete ' + safeCell(row.project_id, 20) + ' ' + safeCell(row.request_id, 20) + ' <مرجع الاسترداد الحقيقي>'
        );
      }
      lines.push('', '💳 طلبات الدفع اليدوي:');
      if (!payments.rows.length) lines.push('لا توجد طلبات دفع معلّقة.');
      for (const row of payments.rows) {
        lines.push(
          'المشروع #' + safeCell(row.project_id, 20) + ' — ' + safeCell(row.project_name),
          'دفعة #' + safeCell(row.payment_id, 20) + ' | ' + safeCell(row.description),
          'المبلغ: ' + safeCell(row.amount_minor, 30) + ' ' + safeCell(row.currency, 3),
          '/payment-complete ' + safeCell(row.project_id, 20) + ' ' + safeCell(row.payment_id, 20) + ' <مرجع الإيصال>',
          '/payment-fail ' + safeCell(row.project_id, 20) + ' ' + safeCell(row.payment_id, 20) + ' <سبب الفشل>'
        );
      }
      lines.push('', 'لا تستخدم أمر الإكمال إلا بعد تنفيذ العملية فعلياً والتحقق من مرجعها.');
      return ctx.reply(lines.join('\n').slice(0, 3900));
    } catch (error) {
      logger.error('MANUAL OPERATIONS LIST FAILED:', safeErrorSummary(error, 'Manual operations list failed'));
      return ctx.reply('تعذر تحميل العمليات اليدوية. لم يتم تغيير أي عملية.');
    }
  }

  async function transition(ctx, kind, status) {
    if (await isAdmin(ctx) !== true) return ctx.reply('⛔ غير مصرح لك.');
    const parsed = parseOperationArgs(ctx.match);
    if (!parsed) {
      const command = kind === 'topup' ? 'topup' : kind === 'topup_refund' ? 'topup-refund' : 'payment';
      const isCompletion = ['succeeded', 'fulfilled', 'refunded'].includes(status);
      const label = isCompletion ? 'مرجع التنفيذ الحقيقي' : 'سبب الفشل';
      return ctx.reply('الصيغة: /' + command + '-' + (isCompletion ? 'complete' : 'fail') +
        ' <projectId> <recordId> <' + label + '>');
    }
    if (!service) return ctx.reply('خدمة العمليات اليدوية غير متصلة حالياً.');
    try {
      const context = await resolveProjectContext(parsed.projectId, ctx.from?.id);
      if (kind === 'topup') {
        if (!service.topupsCatalog || typeof service.topupsCatalog.transitionTopupWorkItem !== 'function') {
          throw new Error('Top-up manual operations are unavailable.');
        }
        await service.topupsCatalog.transitionTopupWorkItem({
          context, requestId: parsed.recordId, status,
          ...(status === 'fulfilled'
            ? { evidenceReference: parsed.evidence }
            : { failureReason: parsed.evidence })
        });
      } else if (kind === 'topup_refund') {
        if (!service.topupsCatalog || typeof service.topupsCatalog.transitionRefund !== 'function') {
          throw new Error('Top-up refund operations are unavailable.');
        }
        await service.topupsCatalog.transitionRefund({
          context, requestId: parsed.recordId, status,
          evidenceReference: parsed.evidence
        });
      } else {
        if (!service.manualPaymentCatalog || typeof service.manualPaymentCatalog.transitionPayment !== 'function') {
          throw new Error('Manual payment operations are unavailable.');
        }
        await service.manualPaymentCatalog.transitionPayment({
          context, paymentId: parsed.recordId, status,
          ...(status === 'succeeded'
            ? { evidenceReference: parsed.evidence }
            : { failureReason: parsed.evidence })
        });
      }
      const operationLabel = kind === 'topup' ? '📲 تم تحديث طلب الشحن #' :
        kind === 'topup_refund' ? '💸 تم تحديث استرداد الشحن #' : '💳 تم تحديث الدفعة #';
      return ctx.reply(operationLabel + parsed.recordId + ' إلى الحالة ' + status + '.');
    } catch (error) {
      logger.error('MANUAL OPERATION TRANSITION FAILED:', kind, safeErrorSummary(error, 'Manual operation transition failed'));
      return ctx.reply('تعذر تحديث العملية. لم يتم تجاوز التحقق أو تسجيل نجاح بلا دليل.');
    }
  }

  return Object.freeze({
    showPending,
    register(bot) {
      bot.command('manual-operations', showPending);
      bot.command('topup-complete', ctx => transition(ctx, 'topup', 'fulfilled'));
      bot.command('topup-fail', ctx => transition(ctx, 'topup', 'failed'));
      bot.command('topup-refund-complete', ctx => transition(ctx, 'topup_refund', 'refunded'));
      bot.command('payment-complete', ctx => transition(ctx, 'payment', 'succeeded'));
      bot.command('payment-fail', ctx => transition(ctx, 'payment', 'failed'));
      return this;
    }
  });
}

module.exports = {
  safeCell,
  parseOperationArgs,
  createProductEngineManualOperationsTelegram
};
