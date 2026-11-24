'use strict';

const OWNER_OR_STAFF_ACTIONS = new Set([
  'approve_specification',
  'staff_reply'
]);

/**
 * Per-customer-bot trust-boundary adapter. Project and bot IDs are captured
 * from the trusted database bot record at construction time, never accepted
 * from Telegram message text, callback data, or request payload.
 */
function createTelegramProductEngineDispatcher({ service, projectId, botId, clientTelegramUserId } = {}) {
  if (!service || typeof service.dispatch !== 'function') {
    throw new TypeError('A product engine service with dispatch() is required.');
  }
  if (!/^\d+$/.test(String(projectId || ''))) {
    throw new TypeError('A trusted database project ID is required.');
  }
  if (!/^\d+$/.test(String(botId || ''))) {
    throw new TypeError('A trusted database bot ID is required.');
  }

  if (!/^\\d+$/.test(String(clientTelegramUserId || ''))) {
    throw new TypeError('A trusted database client Telegram ID is required.');
  }

  const trustedProjectId = String(projectId);
  const trustedBotId = String(botId);
  const trustedClientTelegramUserId = String(clientTelegramUserId);

  async function dispatch(ctx, {
    productKey,
    action,
    payload = {}
  } = {}) {
    const telegramUserId = ctx?.from?.id;
    if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0) {
      throw new TypeError('A verified Telegram sender is required.');
    }
    if (ctx?.chat?.type !== 'private' || ctx.chat.id !== telegramUserId) {
      throw new Error('Product-engine customer actions are available only in the sender private chat.');
    }
    if (typeof productKey !== 'string' || !productKey.trim() ||
        typeof action !== 'string' || !action.trim()) {
      throw new TypeError('A product key and action are required.');
    }
    if (OWNER_OR_STAFF_ACTIONS.has(action)) {
      throw new Error('Privileged owner or staff actions require a separate authorized dispatcher.');
    }

    return service.dispatch({
      clientTelegramUserId: trustedClientTelegramUserId,
      actorTelegramUserId: String(telegramUserId),
      projectId: trustedProjectId,
      botId: trustedBotId,
      productKey,
      action,
      payload
    });
  }

  return Object.freeze({ dispatch });
}

module.exports = { createTelegramProductEngineDispatcher };
