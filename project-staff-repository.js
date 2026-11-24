'use strict';

const MAX_TELEGRAM_ID = 9223372036854775807n;
const STAFF_PERMISSIONS = Object.freeze([
  'support.reply',
  'services.manage',
  'booking.manage',
  'restaurant.manage',
  'store.manage',
  'topups.manage',
  'payments.manage'
]);

function tenantOf(context) {
  const projectId = String(context?.project?.id || '');
  const clientId = String(context?.tenant?.clientId || '');
  const telegramUserId = String(context?.tenant?.telegramUserId || '');
  if (!/^\d+$/.test(projectId) || !/^\d+$/.test(clientId) || !/^\d+$/.test(telegramUserId)) {
    throw new TypeError('Verified staff project and tenant context is required.');
  }
  return { projectId, clientId, telegramUserId };
}

function normalizePermissions(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > STAFF_PERMISSIONS.length) {
    throw new TypeError('Staff permissions must be a non-empty allowlisted array.');
  }
  const permissions = [...new Set(value.map(String))];
  if (permissions.length !== value.length ||
      permissions.some(permission => !STAFF_PERMISSIONS.includes(permission))) {
    throw new TypeError('Staff permissions contain duplicates or unsupported values.');
  }
  return permissions.sort();
}

function createProjectStaffRepository({ pool, authorizeOwner, clock = () => Date.now() } = {}) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool with query/connect is required for project staff.');
  }
  if (typeof authorizeOwner !== 'function' || typeof clock !== 'function') {
    throw new TypeError('Project staff requires owner authorization and a clock.');
  }

  async function assertOwner(context) {
    const tenant = tenantOf(context);
    const actorTelegramUserId = String(context?.actor?.telegramUserId || '');
    if (!/^\d+$/.test(actorTelegramUserId) ||
        await authorizeOwner({ context, actorTelegramUserId, projectId: tenant.projectId }) !== true) {
      throw new Error('Only the verified project owner can manage staff access.');
    }
    const result = await pool.query(`
      SELECT p.id FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      WHERE p.id = $1 AND p.client_id = $2 AND c.telegram_user_id = $3
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, tenant.telegramUserId]);
    if (result.rowCount !== 1) throw new Error('Project ownership could not be verified for staff management.');
    return tenant;
  }

  async function grantStaff({ context, telegramUserId, permissions } = {}) {
    const tenant = await assertOwner(context);
    const staffId = String(telegramUserId || '');
    if (!/^\d{1,20}$/.test(staffId) || BigInt(staffId) <= 0n) {
      throw new TypeError('Staff Telegram user ID is invalid.');
    }
    const grants = normalizePermissions(permissions);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(`
        INSERT INTO project_staff (
          project_id, client_id, telegram_user_id, permissions,
          is_active, granted_by_telegram_user_id, revoked_at, updated_at
        ) VALUES ($1, $2, $3, $4::jsonb, TRUE, $5, NULL, NOW())
        ON CONFLICT (project_id, telegram_user_id) DO UPDATE
          SET client_id = EXCLUDED.client_id,
              permissions = EXCLUDED.permissions,
              is_active = TRUE,
              granted_by_telegram_user_id = EXCLUDED.granted_by_telegram_user_id,
              revoked_at = NULL,
              updated_at = NOW()
        RETURNING telegram_user_id, permissions, is_active, created_at, updated_at
      `, [tenant.projectId, tenant.clientId, staffId, JSON.stringify(grants), tenant.telegramUserId]);
      await client.query(`
        INSERT INTO project_events(project_id, event_type, details)
        VALUES ($1, 'project_staff.granted', jsonb_build_object(
          'staffTelegramUserId', $2::text,
          'permissions', $3::jsonb,
          'grantedByTelegramUserId', $4::text
        ))
      `, [tenant.projectId, staffId, JSON.stringify(grants), tenant.telegramUserId]);
      await client.query('COMMIT');
      return {
        telegramUserId: String(result.rows[0].telegram_user_id),
        permissions: result.rows[0].permissions,
        isActive: result.rows[0].is_active === true
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function revokeStaff({ context, telegramUserId } = {}) {
    const tenant = await assertOwner(context);
    const staffId = String(telegramUserId || '');
    if (!/^\d{1,20}$/.test(staffId) || BigInt(staffId) <= 0n) {
      throw new TypeError('Staff Telegram user ID is invalid.');
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(`
        UPDATE project_staff
        SET is_active = FALSE, revoked_at = NOW(), updated_at = NOW()
        WHERE project_id = $1 AND client_id = $2 AND telegram_user_id = $3
          AND is_active = TRUE
        RETURNING telegram_user_id
      `, [tenant.projectId, tenant.clientId, staffId]);
      if (result.rowCount === 1) {
        await client.query(`
          INSERT INTO project_events(project_id, event_type, details)
          VALUES ($1, 'project_staff.revoked', jsonb_build_object(
            'staffTelegramUserId', $2::text,
            'revokedByTelegramUserId', $3::text
          ))
        `, [tenant.projectId, staffId, tenant.telegramUserId]);
      }
      await client.query('COMMIT');
      return { revoked: result.rowCount === 1, telegramUserId: staffId };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function listStaff({ context } = {}) {
    const tenant = await assertOwner(context);
    const result = await pool.query(`
      SELECT telegram_user_id AS "telegramUserId", permissions,
        is_active AS "isActive", granted_by_telegram_user_id AS "grantedByTelegramUserId",
        created_at AS "createdAt", updated_at AS "updatedAt", revoked_at AS "revokedAt"
      FROM project_staff
      WHERE project_id = $1 AND client_id = $2
      ORDER BY is_active DESC, telegram_user_id ASC
      LIMIT 200
    `, [tenant.projectId, tenant.clientId]);
    return result.rows.map(row => ({ ...row, telegramUserId: String(row.telegramUserId) }));
  }

  async function authorize(context, permission = 'support.reply') {
    if (!STAFF_PERMISSIONS.includes(permission)) return false;
    let tenant;
    try { tenant = tenantOf(context); } catch { return false; }
    const actorId = String(context?.actor?.telegramUserId || '');
    if (!/^\d{1,20}$/.test(actorId) || BigInt(actorId) <= 0n) return false;
    const result = await pool.query(`
      SELECT 1
      FROM project_staff
      WHERE project_id = $1 AND client_id = $2
        AND telegram_user_id = $3 AND is_active = TRUE AND revoked_at IS NULL
        AND permissions ? $4
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, actorId, permission]);
    return result.rowCount === 1;
  }

  async function authorizeActor({ projectId, telegramUserId, permission = 'support.reply' } = {}) {
    const project = String(projectId || '');
    const actorId = String(telegramUserId || '');
    if (!/^\d+$/.test(project) || !/^\d{1,20}$/.test(actorId) ||
        BigInt(actorId) <= 0n || !STAFF_PERMISSIONS.includes(permission)) return false;
    const result = await pool.query(`
      SELECT 1 FROM project_staff
      WHERE project_id = $1 AND telegram_user_id = $2
        AND is_active = TRUE AND revoked_at IS NULL
        AND permissions ? $3
      LIMIT 1
    `, [project, actorId, permission]);
    return result.rowCount === 1;
  }

  return Object.freeze({ grantStaff, revokeStaff, listStaff, authorize, authorizeActor });
}

module.exports = { STAFF_PERMISSIONS, createProjectStaffRepository };
