'use strict';

const PRIVILEGED_ACTIONS = Object.freeze({
  approve_specification: 'owner',
  staff_reply: 'staff'
});

/**
 * Owner/staff trust-boundary adapter for the master Telegram bot.
 * The actor is authenticated from the private Telegram update; tenant identity
 * is resolved from PostgreSQL and is never accepted from callback data.
 */
function createTelegramPrivilegedProductEngineDispatcher({
  service,
  pool,
  authorizeActor
} = {}) {
  if (!service || typeof service.dispatchPrivileged !== 'function') {
    throw new TypeError('A product engine service with dispatchPrivileged() is required.');
  }
  if (!pool || typeof pool.query !== 'function') {
    throw new TypeError('A PostgreSQL query interface is required.');
  }
  if (typeof authorizeActor !== 'function') {
    throw new TypeError('A privileged Telegram actor authorization function is required.');
  }

  async function dispatch(ctx, {
    projectId,
    botId = null,
    productKey,
    action,
    payload = {}
  } = {}) {
    const actorId = ctx?.from?.id;
    if (!Number.isSafeInteger(actorId) || actorId <= 0 ||
        ctx?.chat?.type !== 'private' ||
        String(ctx.chat.id) !== String(actorId)) {
      throw new TypeError('A verified private Telegram sender is required.');
    }
    if (!/^\d+$/.test(String(projectId || ''))) {
      throw new TypeError('A valid project ID is required.');
    }
    if (botId !== null && !/^\d+$/.test(String(botId))) {
      throw new TypeError('A valid bot ID is required when supplied.');
    }
    if (typeof productKey !== 'string' || !productKey.trim() ||
        typeof action !== 'string' || !action.trim()) {
      throw new TypeError('A product key and action are required.');
    }

    const role = PRIVILEGED_ACTIONS[action];
    if (!role || (action === 'approve_specification' && productKey !== 'custom') ||
        (action === 'staff_reply' && productKey !== 'support')) {
      throw new Error('This dispatcher accepts only explicitly privileged owner/staff actions.');
    }

    const allowed = await authorizeActor(ctx, {
      role,
      actorTelegramUserId: String(actorId),
      projectId: String(projectId)
    });
    if (allowed !== true) throw new Error('Privileged Telegram authorization failed.');

    // Resolve the tenant from the authoritative project/client relation.
    // No tenant identifier is accepted from the Telegram callback or payload.
    const tenant = await pool.query(`
      SELECT p.id AS project_id, p.client_id, c.telegram_user_id
      FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      WHERE p.id = $1
      LIMIT 1
    `, [String(projectId)]);
    if (tenant.rowCount !== 1 || !Array.isArray(tenant.rows) ||
        tenant.rows.length !== 1 ||
        String(tenant.rows[0].project_id || '') !== String(projectId) ||
        !/^\d+$/.test(String(tenant.rows[0].client_id || '')) ||
        !/^\d+$/.test(String(tenant.rows[0].telegram_user_id || ''))) {
      throw new Error('Project tenant could not be authoritatively resolved.');
    }

    const context = Object.freeze({
      tenant: Object.freeze({
        clientId: String(tenant.rows[0].client_id),
        telegramUserId: String(tenant.rows[0].telegram_user_id)
      }),
      actor: Object.freeze({ telegramUserId: String(actorId) }),
      project: Object.freeze({ id: String(tenant.rows[0].project_id) }),
      botId: botId === null ? null : String(botId)
    });

    return service.dispatchPrivileged({
      context,
      productKey,
      action,
      payload
    });
  }

  return Object.freeze({ dispatch });
}

module.exports = {
  PRIVILEGED_ACTIONS,
  createTelegramPrivilegedProductEngineDispatcher
};
