'use strict';

const { isPrivateAdmin } = require('./telegram-admin-auth');

function createProductEngineTelegramAuthorizers({ adminId, staffRepository = null } = {}) {
  const configuredAdminId = String(adminId ?? '');
  if (!/^\d+$/.test(configuredAdminId)) {
    throw new TypeError('A numeric configured Telegram administrator ID is required.');
  }

  function authorizeActor(ctx, { role, projectId, actorTelegramUserId } = {}) {
    const actorId = String(actorTelegramUserId ?? ctx?.from?.id ?? '');
    if (!/^\\d+$/.test(String(projectId || '')) || !/^\\d{1,19}$/.test(actorId)) return false;
    if (role === 'owner') {
      return isPrivateAdmin(ctx, configuredAdminId) &&
        String(ctx?.chat?.id) === actorId &&
        String(ctx?.from?.id) === actorId;
    }
    if (role === 'staff' && ctx?.chat?.type === 'private' &&
        String(ctx?.chat?.id) === actorId && String(ctx?.from?.id) === actorId &&
        staffRepository && typeof staffRepository.authorizeActor === 'function') {
      return staffRepository.authorizeActor({
        projectId: String(projectId),
        telegramUserId: actorId,
        permission: 'support.reply'
      });
    }
    return false;
  }

  function authorizeOwner({ context, actorTelegramUserId, projectId } = {}) {
    const actorId = String(actorTelegramUserId || '');
    const tenantOwnerId = String(context?.tenant?.telegramUserId || '');
    return /^\d+$/.test(String(projectId || '')) &&
      /^\d+$/.test(actorId) &&
      /^\d+$/.test(tenantOwnerId) &&
      String(context?.project?.id || '') === String(projectId) &&
      String(context?.actor?.telegramUserId || '') === actorId &&
      (actorId === tenantOwnerId || actorId === configuredAdminId);
  }

  // Staff access remains denied until a persistent, auditable staff-role
  // registry and revocation path are implemented.
  function authorizeStaff(context, permission = 'support.reply') {
    if (!staffRepository || typeof staffRepository.authorize !== 'function') return false;
    return staffRepository.authorize(context, permission);
  }

  return Object.freeze({ authorizeActor, authorizeOwner, authorizeStaff });
}

module.exports = { createProductEngineTelegramAuthorizers };
