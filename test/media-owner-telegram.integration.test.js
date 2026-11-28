'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('owner Telegram media catalog commands persist rights-verified sources and assets in disposable PostgreSQL', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { createProductEngineService } = require('../product-engine-service');
  const { createMediaOwnerTelegram } = require('../product-engine-media-owner-telegram');
  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const ownerTelegramUserId = String(710000000000 + Math.floor(Math.random() * 80000000000));
  const outsiderTelegramUserId = String(Number(ownerTelegramUserId) + 1);
  let clientId;
  let projectId;
  let outsiderClientId;
  let outsiderProjectId;

  function fakeBot() {
    const commands = new Map();
    return { commands, command(name, handler) { commands.set(name, handler); } };
  }
  function fakeContext(match, actorId) {
    return {
      match,
      from: { id: Number(actorId) },
      chat: { id: Number(actorId), type: 'private' },
      replies: [],
      async reply(message) { this.replies.push(message); return message; }
    };
  }

  try {
    pool.options.ssl = false;
    const owner = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [ownerTelegramUserId, 'Media owner Telegram integration']);
    clientId = owner.rows[0].id;
    const project = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'media', 'spec_approved') RETURNING id",
      [clientId, 'Media owner Telegram integration ' + suffix]);
    projectId = project.rows[0].id;

    const outsider = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [outsiderTelegramUserId, 'Media outsider Telegram integration']);
    outsiderClientId = outsider.rows[0].id;
    const outsiderProject = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'media', 'spec_approved') RETURNING id",
      [outsiderClientId, 'Media outsider Telegram integration ' + suffix]);
    outsiderProjectId = outsiderProject.rows[0].id;

    const authorizeOwner = async ({ context, actorTelegramUserId, projectId: targetProjectId }) =>
      actorTelegramUserId === context?.tenant?.telegramUserId &&
      actorTelegramUserId === context?.actor?.telegramUserId &&
      String(targetProjectId) === String(context?.project?.id);
    const service = createProductEngineService({ pool, authorizeOwner });
    const bot = fakeBot();
    createMediaOwnerTelegram({ pool, service, authorizeOwner, logger: { error() {} } }).register(bot);

    const sourceId = 'tg-source-' + suffix;
    const itemId = 'tg-item-' + suffix;
    const invalidSource = fakeContext(
      projectId + '|bad-source-' + suffix + '|Invalid territory source|licensed|contract-invalid|TR,,US|none',
      ownerTelegramUserId);
    await bot.commands.get('media-source')(invalidSource);
    assert.match(invalidSource.replies[0], /تعذر تنفيذ/);

    const sourceCtx = fakeContext(
      projectId + '|' + sourceId + '|Telegram library|licensed|contract-' + suffix + '|TR|none',
      ownerTelegramUserId);
    await bot.commands.get('media-source')(sourceCtx);
    assert.match(sourceCtx.replies[0], /pending/);

    const approveCtx = fakeContext(projectId + '|' + sourceId, ownerTelegramUserId);
    await bot.commands.get('media-approve')(approveCtx);
    assert.match(approveCtx.replies[0], /تم اعتماد المصدر/);

    const privateUrl = 'https://media.example.test/private/' + suffix;
    const assetCtx = fakeContext(
      projectId + '|' + itemId + '|' + sourceId + '|Telegram asset|movie|free|' +
      new Date(Date.now() + 3600000).toISOString() + '|' + privateUrl + '|Integration asset',
      ownerTelegramUserId);
    await bot.commands.get('media-asset')(assetCtx);
    assert.match(assetCtx.replies[0], /دون إظهار رابط الوصول/);
    assert.doesNotMatch(assetCtx.replies.join('\n'), new RegExp(privateUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    const rows = await service.mediaCatalog.searchCatalog({
      context: {
        project: { id: String(projectId) },
        tenant: { clientId: String(clientId), telegramUserId: ownerTelegramUserId }
      },
      query: 'Telegram asset',
      territory: 'TR'
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].itemId, itemId);
    assert.equal('accessUrl' in rows[0], false);

    const expiredAsset = fakeContext(
      projectId + '|expired-' + itemId + '|' + sourceId + '|Expired asset|movie|free|' +
      new Date(Date.now() - 1000).toISOString() + '|https://media.example.test/expired/' + suffix + '|Expired fixture',
      ownerTelegramUserId);
    await bot.commands.get('media-asset')(expiredAsset);
    assert.match(expiredAsset.replies[0], /تعذر تنفيذ/);

    const unauthorized = fakeContext(projectId + '|' + sourceId, outsiderTelegramUserId);
    await bot.commands.get('media-approve')(unauthorized);
    assert.match(unauthorized.replies[0], /تعذر تنفيذ/);
    const stillPendingOrApproved = await pool.query(
      'SELECT status FROM media_sources WHERE project_id = $1 AND source_code = $2',
      [projectId, sourceId]);
    assert.equal(stillPendingOrApproved.rows[0].status, 'approved');
  } finally {
    if (projectId) {
      await pool.query('DELETE FROM media_assets WHERE project_id = $1', [projectId]);
      await pool.query('DELETE FROM media_sources WHERE project_id = $1', [projectId]);
      await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    }
    if (outsiderProjectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [outsiderProjectId]);
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    if (outsiderClientId) await pool.query('DELETE FROM clients WHERE id = $1', [outsiderClientId]);
  }
});
