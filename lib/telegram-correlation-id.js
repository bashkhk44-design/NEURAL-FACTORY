'use strict';

const TELEGRAM_CORRELATION_ID = Symbol('neural-factory.telegram-correlation-id');

function attachTelegramCorrelationId(update, correlationId) {
  if (!update || typeof update !== 'object' || Array.isArray(update) || !isCorrelationId(correlationId)) {
    throw new TypeError('A Telegram update and valid correlationId are required');
  }
  Object.defineProperty(update, TELEGRAM_CORRELATION_ID, {
    value: correlationId,
    enumerable: false,
    configurable: false,
    writable: false
  });
  return update;
}

function getTelegramCorrelationId(update) {
  return update && typeof update === 'object' ? update[TELEGRAM_CORRELATION_ID] : undefined;
}

function createTelegramCorrelationId({ botId, updateId } = {}) {
  const bot = String(botId ?? '');
  const update = String(updateId ?? '');
  if (!/^\d{1,20}$/.test(bot) || BigInt(bot) <= 0n ||
      !/^\d{1,20}$/.test(update)) {
    throw new TypeError('A valid Telegram bot and update identity is required');
  }
  return 'tg:' + bot + ':' + update;
}

function isCorrelationId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
}

module.exports = {
  TELEGRAM_CORRELATION_ID,
  attachTelegramCorrelationId,
  getTelegramCorrelationId,
  createTelegramCorrelationId,
  isCorrelationId
};
