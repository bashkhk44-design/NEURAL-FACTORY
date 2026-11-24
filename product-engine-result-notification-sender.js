'use strict';

const { Bot } = require('grammy');

function createTelegramResultNotificationSender({
  repository,
  decryptToken,
  BotClass = Bot
} = {}) {
  if (!repository || typeof repository.resolveAuthorizedDeliveryTarget !== 'function') {
    throw new TypeError('An ownership-verifying notification repository is required');
  }
  if (typeof decryptToken !== 'function') throw new TypeError('decryptToken(record) is required');
  if (typeof BotClass !== 'function') throw new TypeError('A Telegram Bot constructor is required');

  return async function deliverResultNotification({ notification, scope } = {}) {
    if (!notification || typeof notification.message !== 'string' ||
        !notification.message.trim() || notification.message.length > 3500) {
      throw new TypeError('A bounded customer-facing notification is required');
    }
    if (!scope || typeof scope !== 'object') throw new TypeError('Trusted notification scope is required');

    const target = await repository.resolveAuthorizedDeliveryTarget({
      botId: scope.botId,
      projectId: scope.projectId,
      clientId: scope.clientId,
      telegramUserId: scope.telegramUserId
    });
    if (!target || !target.token_ciphertext ||
        !['polling', 'webhook'].includes(target.transport_mode)) {
      const error = new Error('Customer bot is no longer authorized to deliver this notification');
      error.code = 'NOTIFICATION_TARGET_BLOCKED';
      throw error;
    }

    // Decrypt only after authoritative ownership/release checks and keep the
    // plaintext token inside this call. Never return it or place it in a queue.
    const token = await decryptToken(target);
    if (typeof token !== 'string' || !token.trim()) {
      const error = new Error('Customer bot credential could not be decrypted');
      error.code = 'NOTIFICATION_CREDENTIAL_INVALID';
      throw error;
    }

    const bot = new BotClass(token);
    try {
      await bot.api.sendMessage(String(scope.telegramUserId), notification.message);
      return { accepted: true };
    } catch (cause) {
      const status = Number(cause?.error_code || cause?.status || cause?.statusCode || 0);
      const retryAfter = Number(cause?.parameters?.retry_after || cause?.retry_after || 0);
      const error = new Error('Telegram result notification delivery failed');
      if (status === 429) {
        error.code = 'TELEGRAM_RATE_LIMIT';
        if (Number.isInteger(retryAfter) && retryAfter > 0) {
          error.retryAfterSeconds = Math.min(retryAfter, 86400);
        }
      } else if (status === 401) {
        error.code = 'NOTIFICATION_CREDENTIAL_INVALID';
      } else if (status === 400 || status === 403) {
        error.code = 'NOTIFICATION_TARGET_BLOCKED';
      } else if (status >= 500) {
        error.code = 'TELEGRAM_SERVER_ERROR';
      } else {
        error.code = 'TELEGRAM_DELIVERY_FAILED';
      }
      throw error;
    }
  };
}

module.exports = { createTelegramResultNotificationSender };
