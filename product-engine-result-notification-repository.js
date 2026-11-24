'use strict';

const ID = /^\d{1,20}$/;

function requiredId(value, name) {
  const normalized = String(value ?? '');
  if (!ID.test(normalized) || BigInt(normalized) <= 0n) {
    throw new TypeError(name + ' must be a positive integer identifier');
  }
  return normalized;
}

function safeWorkerId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(value)) {
    throw new TypeError('A safe notification workerId is required');
  }
  return value;
}

function createProductEngineResultNotificationRepository({ pool } = {}) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool with query/connect is required');
  }

  async function claimNotificationBatch({ workerId, limit = 10, leaseSeconds = 60 } = {}) {
    const owner = safeWorkerId(workerId);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new RangeError('Notification claim limit must be 1-50');
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 3600) {
      throw new RangeError('Notification leaseSeconds must be 10-3600');
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE product_engine_result_notifications
         SET status = 'dead_letter', locked_by = NULL, locked_at = NULL,
             last_error_code = COALESCE(last_error_code, 'MAX_ATTEMPTS_EXHAUSTED'),
             updated_at = NOW()
         WHERE attempts >= max_attempts
           AND (
             (status = 'pending' AND available_at <= NOW())
             OR (status = 'processing' AND locked_at < NOW() - ($1::int * INTERVAL '1 second'))
           )`,
        [leaseSeconds]
      );
      const candidates = await client.query(
        `SELECT id
         FROM product_engine_result_notifications
         WHERE attempts < max_attempts
           AND (
             (status = 'pending' AND available_at <= NOW())
             OR (status = 'processing' AND locked_at < NOW() - ($1::int * INTERVAL '1 second'))
           )
         ORDER BY available_at ASC, id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT $2`,
        [leaseSeconds, limit]
      );
      if (!candidates.rowCount) {
        await client.query('COMMIT');
        return [];
      }
      const ids = candidates.rows.map(row => String(row.id));
      const claimed = await client.query(
        `UPDATE product_engine_result_notifications
         SET status = 'processing', attempts = attempts + 1,
             lease_generation = lease_generation + 1,
             locked_by = $2, locked_at = NOW(), updated_at = NOW(),
             last_error_code = NULL
         WHERE id = ANY($1::bigint[])
         RETURNING id, source_dispatch_outbox_id,
                   'product_engine.result_notification'::text AS event_type,
                   session_id, bot_id, project_id,
                   client_id, telegram_user_id, notification_kind, payload,
                   attempts, max_attempts, lease_generation, locked_by, locked_at`,
        [ids, owner]
      );
      await client.query('COMMIT');
      return claimed.rows;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }

  async function renewNotificationLease({ id, workerId, leaseGeneration, leaseSeconds = 60 } = {}) {
    const notificationId = requiredId(id, 'notificationId');
    const generation = requiredId(leaseGeneration, 'leaseGeneration');
    const owner = safeWorkerId(workerId);
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 3600) {
      throw new RangeError('Notification leaseSeconds must be 10-3600');
    }
    const result = await pool.query(
      `UPDATE product_engine_result_notifications
       SET locked_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND status = 'processing'
         AND locked_by = $2 AND lease_generation = $3
         AND locked_at >= NOW() - ($4::int * INTERVAL '1 second')
       RETURNING id`,
      [notificationId, owner, generation, leaseSeconds]
    );
    return result.rowCount === 1;
  }

  async function completeNotification({ id, workerId, leaseGeneration, leaseSeconds = 60 } = {}) {
    const notificationId = requiredId(id, 'notificationId');
    const generation = requiredId(leaseGeneration, 'leaseGeneration');
    const owner = safeWorkerId(workerId);
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 3600) {
      throw new RangeError('Notification leaseSeconds must be 10-3600');
    }
    const result = await pool.query(
      `UPDATE product_engine_result_notifications
       SET status = 'delivered', delivered_at = NOW(),
           locked_by = NULL, locked_at = NULL, updated_at = NOW(),
           last_error_code = NULL
       WHERE id = $1 AND status = 'processing'
         AND locked_by = $2 AND lease_generation = $3
         AND locked_at >= NOW() - ($4::int * INTERVAL '1 second')
       RETURNING id`,
      [notificationId, owner, generation, leaseSeconds]
    );
    return result.rowCount === 1;
  }

  async function failNotification({
    id, workerId, leaseGeneration, error, retryDelaySeconds = 30, leaseSeconds = 60
  } = {}) {
    const notificationId = requiredId(id, 'notificationId');
    const generation = requiredId(leaseGeneration, 'leaseGeneration');
    const owner = safeWorkerId(workerId);
    if (!Number.isInteger(retryDelaySeconds) || retryDelaySeconds < 0 || retryDelaySeconds > 86400) {
      throw new RangeError('retryDelaySeconds must be 0-86400');
    }
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 3600) {
      throw new RangeError('Notification leaseSeconds must be 10-3600');
    }
    const rawCode = String(error?.code || 'DELIVERY_FAILED').toUpperCase();
    const errorCode = /^[A-Z0-9_]{1,64}$/.test(rawCode) ? rawCode : 'DELIVERY_FAILED';
    const result = await pool.query(
      `UPDATE product_engine_result_notifications
       SET status = CASE
             WHEN $4 IN ('NOTIFICATION_TARGET_BLOCKED','NOTIFICATION_CREDENTIAL_INVALID') THEN 'blocked'
             WHEN attempts >= max_attempts THEN 'dead_letter'
             ELSE 'pending' END,
           available_at = CASE
             WHEN $4 IN ('NOTIFICATION_TARGET_BLOCKED','NOTIFICATION_CREDENTIAL_INVALID')
               OR attempts >= max_attempts THEN available_at
             ELSE NOW() + ($5::int * INTERVAL '1 second') END,
           locked_by = NULL, locked_at = NULL, updated_at = NOW(),
           last_error_code = $4
       WHERE id = $1 AND status = 'processing'
         AND locked_by = $2 AND lease_generation = $3
         AND locked_at >= NOW() - ($6::int * INTERVAL '1 second')
       RETURNING id, status, attempts, max_attempts, last_error_code`,
      [notificationId, owner, generation, errorCode, retryDelaySeconds, leaseSeconds]
    );
    return result.rows[0] || null;
  }

  async function resolveAuthorizedDeliveryTarget({ botId, projectId, clientId, telegramUserId } = {}) {
    const scope = {
      botId: requiredId(botId, 'botId'),
      projectId: requiredId(projectId, 'projectId'),
      clientId: requiredId(clientId, 'clientId'),
      telegramUserId: requiredId(telegramUserId, 'telegramUserId')
    };
    const result = await pool.query(
      `SELECT b.id, b.project_id, b.client_id,
              b.update_transport AS transport_mode,
              b.token_ciphertext, b.token_iv, b.token_auth_tag,
              c.telegram_user_id
       FROM telegram_bots b
       JOIN clients c ON c.id = b.client_id
       JOIN client_projects p ON p.id = b.project_id AND p.client_id = b.client_id
       JOIN LATERAL (
         SELECT s.version
         FROM project_specs s
         WHERE s.project_id = p.id AND s.status = 'approved'
         ORDER BY s.version DESC LIMIT 1
       ) spec ON TRUE
       JOIN project_release_candidates r
         ON r.project_id = p.id AND r.spec_version = spec.version AND r.status = 'approved'
       JOIN project_deployment_authorizations a
         ON a.release_id = r.id AND a.status = 'authorized'
       WHERE b.id = $1 AND b.project_id = $2 AND b.client_id = $3
         AND c.telegram_user_id = $4
         AND b.active = TRUE AND b.token_ciphertext IS NOT NULL
         AND b.update_transport IN ('polling','webhook')
         AND p.status = 'spec_approved'
       LIMIT 1`,
      [scope.botId, scope.projectId, scope.clientId, scope.telegramUserId]
    );
    if (result.rowCount !== 1) return null;
    const row = result.rows[0];
    if (String(row.id) !== scope.botId ||
        String(row.project_id) !== scope.projectId ||
        String(row.client_id) !== scope.clientId ||
        String(row.telegram_user_id) !== scope.telegramUserId) return null;
    return Object.freeze(row);
  }

  return Object.freeze({
    claimNotificationBatch,
    renewNotificationLease,
    completeNotification,
    failNotification,
    resolveAuthorizedDeliveryTarget
  });
}

module.exports = { createProductEngineResultNotificationRepository, requiredId };
