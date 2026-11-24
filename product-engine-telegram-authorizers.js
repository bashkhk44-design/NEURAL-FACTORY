'use strict';

const { isPrivateAdmin } = require('./telegram-admin-auth');

function createProductEngineTelegramAuthorizers({ adminId } = {}) {
  const configuredAdminId = String(adminId ?? '');
  if (!/^\d+$/.test(configuredAdminId)) {
    throw new TypeError('A numeric configured Telegram administrator ID is required.');
  }

  function authorizeActor(ctx, { role, projectId } = {}) {
    if (role !== 'owner' || !/^\d+$/.test(String(projectId || ''))) return false;
    return isPrivateAdmin(ctx, configuredAdminId) &&
      String(ctx.chat.id) === String(ctx.from.id);
  }

  function authorizeOwner({ context, actorTelegramUserId, projectId } = {}) {
    return /^\d+$/.test(String(projectId || '')) &&
      String(context?.project?.id || '') === String(projectId) &&
      String(context?.actor?.telegramUserId || '') === String(actorTelegramUserId || '') &&
      String(actorTelegramUserId || '') === configuredAdminId;
  }

  // Staff access remains denied until a persistent, auditable staff-role
  // registry and revocation path are implemented.
  function authorizeStaff() {
    return false;
  }

  return Object.freeze({ authorizeActor, authorizeOwner, authorizeStaff });
}

module.exports = { createProductEngineTelegramAuthorizers };
