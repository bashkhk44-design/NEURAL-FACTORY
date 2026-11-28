'use strict';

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

module.exports = { createTelegramCorrelationId, isCorrelationId };
