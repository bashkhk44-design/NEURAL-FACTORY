'use strict';

const { safeErrorSummary } = require('./lib/safe-error-summary');

function splitFields(value, count) {
  const fields = String(value || '').split('|').map(item => item.trim());
  if (fields.length !== count || fields.some(item => !item)) return null;
  return fields;
}

function createMediaOwnerTelegram({ pool, service, authorizeOwner, logger = console } = {}) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('A PostgreSQL query interface is required.');
  if (!service?.mediaCatalog) throw new TypeError('A product-engine media catalog is required.');
  if (typeof authorizeOwner !== 'function') throw new TypeError('Verified owner authorization is required.');

  async function contextFor(ctx, projectId) {
    const actorId = String(ctx?.from?.id || '');
    if (ctx?.chat?.type !== 'private' || String(ctx?.chat?.id || '') !== actorId ||
        !/^\d{1,19}$/.test(actorId) || !/^\d{1,20}$/.test(String(projectId || ''))) {
      throw new Error('Media administration is available only in the verified private owner chat.');
    }
    const result = await pool.query(`
      SELECT p.id AS project_id, p.client_id, c.telegram_user_id
      FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      WHERE p.id = $1
      LIMIT 1
    `, [String(projectId)]);
    if (result.rowCount !== 1) throw new Error('Project or owner was not found.');
    const row = result.rows[0];
    const context = {
      project: Object.freeze({ id: String(row.project_id) }),
      tenant: Object.freeze({
        clientId: String(row.client_id),
        telegramUserId: String(row.telegram_user_id)
      }),
      actor: Object.freeze({ telegramUserId: actorId })
    };
    if (await authorizeOwner({ context, actorTelegramUserId: actorId, projectId: String(projectId) }) !== true) {
      throw new Error('Media catalog administration requires verified owner authorization.');
    }
    return Object.freeze(context);
  }

  async function run(ctx, operation, fields) {
    try {
      const context = await contextFor(ctx, fields[0]);
      const result = await operation(context, fields.slice(1));
      return ctx.reply(result);
    } catch (error) {
      logger.error('MEDIA OWNER TELEGRAM OPERATION FAILED:', safeErrorSummary(error, 'Media administration failed'));
      return ctx.reply('تعذر تنفيذ عملية إدارة الوسائط. لم يتم تجاوز صلاحيات المالك أو اعتماد الحقوق.');
    }
  }

  function register(bot) {
    bot.command('media-source', ctx => {
      const fields = splitFields(ctx.match, 7);
      if (!fields) return ctx.reply(
        'الصيغة: /media-source projectId|sourceId|name|owned-or-licensed-or-customer_authorized|rightsReference|US,TR|validUntilISO-or-none'
      );
      return run(ctx, async (context, values) => {
        const [sourceId, name, rightsBasis, rightsReference, territories, validUntil] = values;
        const source = await service.mediaCatalog.createSource({
          context, sourceId, name, rightsBasis, rightsReference,
          allowedTerritories: territories.split(',').map(value => value.trim()),
          validUntil: validUntil === 'none' ? null : validUntil
        });
        return 'تم تسجيل المصدر #' + source.sourceId + ' بحالة pending. يلزم اعتماد الحقوق قبل إتاحة أي مادة.';
      }, fields);
    });

    bot.command('media-approve', ctx => {
      const fields = splitFields(ctx.match, 2);
      if (!fields) return ctx.reply('الصيغة: /media-approve projectId|sourceId');
      return run(ctx, async (context, values) => {
        const source = await service.mediaCatalog.approveSource({ context, sourceId: values[0] });
        return 'تم اعتماد المصدر #' + source.sourceId + ' بعد التحقق من اكتمال الحقوق وصلاحيتها.';
      }, fields);
    });

    bot.command('media-asset', ctx => {
      const fields = splitFields(ctx.match, 9);
      if (!fields) return ctx.reply(
        'الصيغة: /media-asset projectId|itemId|sourceId|title|kind|free-or-paid|expiresAtISO|httpsURL|summary'
      );
      return run(ctx, async (context, values) => {
        const [itemId, sourceId, title, kind, accessType, expiresAt, accessUrl, summary] = values;
        const asset = await service.mediaCatalog.createAsset({
          context, itemId, sourceId, title, kind, accessType, expiresAt, accessUrl, summary
        });
        return 'تم تسجيل المادة #' + asset.itemId + ' دون إظهار رابط الوصول. ستظل غير متاحة ما لم يكن المصدر معتمداً والحقوق والمنطقة والصلاحية سارية.';
      }, fields);
    });
    return bot;
  }

  return Object.freeze({ register });
}

module.exports = { splitFields, createMediaOwnerTelegram };
