'use strict';

function assertAuthorizedManager(telegramUserId) {
  if (!/^\d+$/.test(String(telegramUserId || ''))) {
    throw new Error('معرّف المدير غير صالح.');
  }
  const managerId = process.env.TELEGRAM_ADMIN_ID;
  if (!managerId || String(telegramUserId) !== String(managerId)) {
    throw new Error('غير مصرح: هذه العملية متاحة للمدير الرئيسي فقط.');
  }
  return true;
}

function assertTelegramUserId(telegramUserId) {
  if (!/^\d+$/.test(String(telegramUserId || ''))) {
    throw new Error('معرّف Telegram غير صالح.');
  }
  return true;
}

module.exports = { assertAuthorizedManager, assertTelegramUserId };
