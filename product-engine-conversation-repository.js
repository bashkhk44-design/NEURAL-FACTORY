'use strict';

const crypto = require('node:crypto');
const { safeErrorSummary } = require('./lib/safe-error-summary');
const SESSION_STATUSES = new Set(['active', 'completed', 'cancelled', 'expired']);
const ID = /^\d{1,20}$/;
const KEY = /^[a-z][a-z0-9_.-]{1,95}$/;

function requiredId(value, name) {
  const normalized = String(value ?? '');
  if (!ID.test(normalized) || BigInt(normalized) <= 0n) {
    throw new TypeError(name + ' must be a positive integer identifier');
  }
  return normalized;
}

function requiredUpdateId(value) {
  const normalized = String(value ?? '');
  if (!/^\d{1,20}$/.test(normalized)) {
    throw new TypeError('updateId must be a non-negative integer identifier');
  }
  return normalized;
}

function validateKey(value, name) {
  if (typeof value !== 'string' || !KEY.test(value)) {
    throw new TypeError(name + ' must be a valid lowercase key');
  }
  return value;
}

function validateScope(scope) {
  if (!scope || typeof scope !== 'object') throw new TypeError('A trusted bot/user scope is required');
  return {
    botId: requiredId(scope.botId, 'botId'),
    projectId: requiredId(scope.projectId, 'projectId'),
    clientId: requiredId(scope.clientId, 'clientId'),
    telegramUserId: requiredId(scope.telegramUserId, 'telegramUserId')
  };
}

const SECRET_FIELD = /(?:token|secret|password|api[_-]?key|authorization|private[_-]?key|credential|card[_-]?number|cvv)/i;

function assertNoSecretMaterial(value, path = 'state', depth = 0) {
  if (depth > 20) throw new TypeError(path + ' exceeds the maximum nesting depth');
  if (!value || typeof value !== 'object') return;
  for (const [key, nested] of Object.entries(value)) {
    if (SECRET_FIELD.test(key)) {
      throw new TypeError('Secret material is not allowed in conversation state or outbox payloads');
    }
    assertNoSecretMaterial(nested, path + '.' + key, depth + 1);
  }
}

function serializeObject(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(name + ' must be a JSON object');
  }
  assertNoSecretMaterial(value, name);
  const serialized = JSON.stringify(value);
  if (typeof serialized !== 'string') throw new TypeError(name + ' must be JSON serializable');
  return serialized;
}

function createProductEngineConversationRepository({ pool, clock = () => new Date() } = {}) {
  if (!pool || typeof pool.connect !== 'function' || typeof pool.query !== 'function') {
    throw new TypeError('A PostgreSQL pool is required');
  }

  async function resolveBotScope({ botId, telegramUserId }) {
    const trustedTelegramUserId = requiredId(telegramUserId, 'telegramUserId');
    const result = await pool.query(
      `SELECT b.id AS "botId", b.project_id AS "projectId", b.client_id AS "clientId"
       FROM telegram_bots b
       JOIN clients c ON c.id = b.client_id
       WHERE b.id = $1 AND b.active = TRUE
         AND b.project_id IS NOT NULL AND b.client_id IS NOT NULL`,
      [requiredId(botId, 'botId')]
    );
    if (result.rowCount !== 1 || !Array.isArray(result.rows) || result.rows.length !== 1) {
      throw new Error('Customer bot is not active or its project ownership binding is invalid');
    }
    return validateScope({ ...result.rows[0], telegramUserId: trustedTelegramUserId });
  }

  async function resolveTrustedScope(scopeInput) {
    if (!scopeInput || typeof scopeInput !== 'object') throw new TypeError('A trusted bot/user scope is required');
    const resolved = await resolveBotScope({
      botId: scopeInput.botId,
      telegramUserId: scopeInput.telegramUserId
    });
    if (scopeInput.projectId !== undefined && String(scopeInput.projectId) !== resolved.projectId) {
      throw new Error('Conversation project scope does not match the bot ownership record');
    }
    if (scopeInput.clientId !== undefined && String(scopeInput.clientId) !== resolved.clientId) {
      throw new Error('Conversation client scope does not match the bot ownership record');
    }
    return resolved;
  }

  async function getSession(scopeInput) {
    const scope = await resolveTrustedScope(scopeInput);
    const result = await pool.query(
      `SELECT id, bot_id, project_id, client_id, telegram_user_id,
              flow_key, step_key, status, state, version, expires_at,
              created_at, updated_at
       FROM product_engine_conversation_sessions
       WHERE bot_id = $1 AND project_id = $2 AND client_id = $3
         AND telegram_user_id = $4
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [scope.botId, scope.projectId, scope.clientId, scope.telegramUserId]
    );
    return result.rows[0] || null;
  }

  async function createSession({ scope: scopeInput, flowKey, stepKey, state = {}, expiresAt }) {
    const scope = await resolveTrustedScope(scopeInput);
    const flow = validateKey(flowKey, 'flowKey');
    const step = validateKey(stepKey, 'stepKey');
    const serializedState = serializeObject(state, 'state');
    const expiry = new Date(expiresAt);
    if (!Number.isFinite(expiry.getTime()) || expiry <= clock()) {
      throw new TypeError('expiresAt must be a future timestamp');
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE product_engine_conversation_sessions
         SET status = 'expired', version = version + 1, updated_at = NOW()
         WHERE bot_id = $1 AND project_id = $2 AND client_id = $3
           AND telegram_user_id = $4 AND status = 'active' AND expires_at <= NOW()`,
        [scope.botId, scope.projectId, scope.clientId, scope.telegramUserId]
      );
      const inserted = await client.query(
        `INSERT INTO product_engine_conversation_sessions
           (bot_id, project_id, client_id, telegram_user_id, flow_key, step_key, state, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
         ON CONFLICT (bot_id, project_id, client_id, telegram_user_id)
           WHERE status = 'active' DO NOTHING
         RETURNING id, bot_id, project_id, client_id, telegram_user_id,
                   flow_key, step_key, status, state, version, expires_at, created_at, updated_at`,
        [scope.botId, scope.projectId, scope.clientId, scope.telegramUserId,
          flow, step, serializedState, expiry.toISOString()]
      );
      if (inserted.rowCount === 1) {
        await client.query('COMMIT');
        return { created: true, session: inserted.rows[0] };
      }
      const existing = await client.query(
        `SELECT id, bot_id, project_id, client_id, telegram_user_id,
                flow_key, step_key, status, state, version, expires_at, created_at, updated_at
         FROM product_engine_conversation_sessions
         WHERE bot_id = $1 AND project_id = $2 AND client_id = $3
           AND telegram_user_id = $4 AND status = 'active'
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        [scope.botId, scope.projectId, scope.clientId, scope.telegramUserId]
      );
      if (existing.rowCount !== 1) throw new Error('Active session conflict could not be resolved');
      await client.query('COMMIT');
      return { created: false, session: existing.rows[0] };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }

  async function createSessionFromUpdate({
    scope: scopeInput, flowKey, stepKey, state = {}, expiresAt,
    updateId, updatePayload, status = 'active', outboxEvent = null
  }) {
    const scope = await resolveTrustedScope(scopeInput);
    const flow = validateKey(flowKey, 'flowKey');
    const step = validateKey(stepKey, 'stepKey');
    if (!['active', 'completed'].includes(status)) {
      throw new TypeError('A new conversation must be active or completed');
    }
    const serializedState = serializeObject(state, 'state');
    const update = requiredUpdateId(updateId);
    const payloadText = typeof updatePayload === 'string' ? updatePayload : JSON.stringify(updatePayload);
    if (typeof payloadText !== 'string') throw new TypeError('updatePayload must be JSON serializable');
    const payloadHash = crypto.createHash('sha256').update(payloadText).digest('hex');
    const expiry = new Date(expiresAt);
    if (!Number.isFinite(expiry.getTime()) || expiry <= clock()) {
      throw new TypeError('expiresAt must be a future timestamp');
    }

    let event = null;
    if (outboxEvent !== null) {
      if (!outboxEvent || typeof outboxEvent !== 'object') throw new TypeError('outboxEvent must be an object');
      event = {
        type: validateKey(outboxEvent.type, 'outboxEvent.type'),
        dedupeKey: String(outboxEvent.dedupeKey || ''),
        payload: serializeObject(outboxEvent.payload || {}, 'outboxEvent.payload')
      };
      if (!/^[A-Za-z0-9:_-]{8,160}$/.test(event.dedupeKey)) {
        throw new TypeError('outboxEvent.dedupeKey must be 8-160 safe characters');
      }
    }
    if (status === 'completed' && !event) {
      throw new TypeError('A completed start requires its transactional outbox event');
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Serialize starts per bot/project/client/Telegram user. This also
      // prevents completed no-input actions from racing past an active session.
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [scope.botId + ':' + scope.projectId + ':' + scope.clientId + ':' + scope.telegramUserId]
      );
      const receipt = await client.query(
        `INSERT INTO product_engine_update_receipts
           (bot_id, project_id, client_id, telegram_user_id, update_id, payload_sha256)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (bot_id, update_id) DO NOTHING RETURNING id`,
        [scope.botId, scope.projectId, scope.clientId, scope.telegramUserId, update, payloadHash]
      );
      if (receipt.rowCount !== 1) {
        const prior = await client.query(
          'SELECT payload_sha256, session_id FROM product_engine_update_receipts WHERE bot_id = $1 AND update_id = $2',
          [scope.botId, update]
        );
        if (prior.rowCount !== 1 || prior.rows[0].payload_sha256 !== payloadHash) {
          throw new Error('Telegram update id was replayed with a different payload');
        }
        const priorSession = prior.rows[0].session_id == null ? null : await client.query(
          `SELECT id, bot_id, project_id, client_id, telegram_user_id,
                flow_key, step_key, status, state, version, expires_at, created_at, updated_at
         FROM product_engine_conversation_sessions
         WHERE id = $1 AND bot_id = $2 AND project_id = $3 AND client_id = $4
           AND telegram_user_id = $5`,
          [prior.rows[0].session_id, scope.botId, scope.projectId, scope.clientId, scope.telegramUserId]
        );
        await client.query('COMMIT');
        return {
          created: false, duplicate: true,
          session: priorSession?.rows[0] || null, outboxId: null
        };
      }

      await client.query(
        `UPDATE product_engine_conversation_sessions
         SET status = 'expired', version = version + 1, updated_at = NOW()
         WHERE bot_id = $1 AND project_id = $2 AND client_id = $3
           AND telegram_user_id = $4 AND status = 'active' AND expires_at <= NOW()`,
        [scope.botId, scope.projectId, scope.clientId, scope.telegramUserId]
      );
      const existing = await client.query(
        `SELECT id, bot_id, project_id, client_id, telegram_user_id,
                flow_key, step_key, status, state, version, expires_at, created_at, updated_at
         FROM product_engine_conversation_sessions
         WHERE bot_id = $1 AND project_id = $2 AND client_id = $3
           AND telegram_user_id = $4 AND status = 'active'
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        [scope.botId, scope.projectId, scope.clientId, scope.telegramUserId]
      );
      if (existing.rowCount === 1) {
        await client.query(
          `UPDATE product_engine_update_receipts
           SET session_id = $3, state = 'processed', processed_at = NOW()
           WHERE bot_id = $1 AND update_id = $2`,
          [scope.botId, update, existing.rows[0].id]
        );
        await client.query('COMMIT');
        return { created: false, duplicate: false, session: existing.rows[0], outboxId: null };
      }

      const inserted = await client.query(
        `INSERT INTO product_engine_conversation_sessions
           (bot_id, project_id, client_id, telegram_user_id, flow_key, step_key, state, status, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
         ON CONFLICT (bot_id, project_id, client_id, telegram_user_id)
           WHERE status = 'active' DO NOTHING
         RETURNING id, bot_id, project_id, client_id, telegram_user_id,
                   flow_key, step_key, status, state, version, expires_at, created_at, updated_at`,
        [scope.botId, scope.projectId, scope.clientId, scope.telegramUserId,
          flow, step, serializedState, status, expiry.toISOString()]
      );

      let session = inserted.rows[0] || null;
      if (!session) {
        const current = await client.query(
          `SELECT id, bot_id, project_id, client_id, telegram_user_id,
                  flow_key, step_key, status, state, version, expires_at, created_at, updated_at
           FROM product_engine_conversation_sessions
           WHERE bot_id = $1 AND project_id = $2 AND client_id = $3
             AND telegram_user_id = $4 AND status = 'active'
           ORDER BY created_at DESC, id DESC LIMIT 1`,
          [scope.botId, scope.projectId, scope.clientId, scope.telegramUserId]
        );
        if (current.rowCount !== 1) throw new Error('Active conversation creation conflict could not be resolved');
        session = current.rows[0];
        await client.query(
          `UPDATE product_engine_update_receipts
           SET session_id = $3, state = 'processed', processed_at = NOW()
           WHERE bot_id = $1 AND update_id = $2`,
          [scope.botId, update, session.id]
        );
        await client.query('COMMIT');
        return { created: false, duplicate: false, session, outboxId: null };
      }

      let outboxId = null;
      if (event) {
        const queued = await client.query(
          `INSERT INTO product_engine_conversation_outbox
             (session_id, bot_id, project_id, client_id, telegram_user_id, event_type, dedupe_key, payload)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
           RETURNING id`,
          [session.id, scope.botId, scope.projectId, scope.clientId, scope.telegramUserId,
            event.type, event.dedupeKey, event.payload]
        );
        outboxId = queued.rows[0].id;
      }
      await client.query(
        `UPDATE product_engine_update_receipts
         SET session_id = $3, state = 'processed', processed_at = NOW()
         WHERE bot_id = $1 AND update_id = $2`,
        [scope.botId, update, session.id]
      );
      await client.query('COMMIT');
      return { created: true, duplicate: false, session, outboxId };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }

  async function transitionFromUpdate({
    scope: scopeInput, sessionId, expectedVersion, updateId, updatePayload,
    flowKey, stepKey, state, status = 'active', expiresAt, outboxEvent = null
  }) {
    const scope = await resolveTrustedScope(scopeInput);
    const id = requiredId(sessionId, 'sessionId');
    const update = requiredUpdateId(updateId);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new TypeError('expectedVersion must be a positive safe integer');
    }
    const flow = validateKey(flowKey, 'flowKey');
    const step = validateKey(stepKey, 'stepKey');
    if (!SESSION_STATUSES.has(status)) throw new TypeError('Invalid session status');
    const serializedState = serializeObject(state, 'state');
    const payloadText = typeof updatePayload === 'string' ? updatePayload : JSON.stringify(updatePayload);
    if (typeof payloadText !== 'string') throw new TypeError('updatePayload must be JSON serializable');
    const payloadHash = crypto.createHash('sha256').update(payloadText).digest('hex');
    const expiry = new Date(expiresAt);
    if (!Number.isFinite(expiry.getTime())) throw new TypeError('expiresAt must be a valid timestamp');

    let event = null;
    if (outboxEvent !== null) {
      if (!outboxEvent || typeof outboxEvent !== 'object') throw new TypeError('outboxEvent must be an object');
      event = {
        type: validateKey(outboxEvent.type, 'outboxEvent.type'),
        dedupeKey: String(outboxEvent.dedupeKey || ''),
        payload: serializeObject(outboxEvent.payload || {}, 'outboxEvent.payload')
      };
      if (!/^[A-Za-z0-9:_-]{8,160}$/.test(event.dedupeKey)) {
        throw new TypeError('outboxEvent.dedupeKey must be 8-160 safe characters');
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const receipt = await client.query(
        `INSERT INTO product_engine_update_receipts
           (bot_id, project_id, client_id, telegram_user_id, update_id, payload_sha256, session_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (bot_id, update_id) DO NOTHING RETURNING id`,
        [scope.botId, scope.projectId, scope.clientId, scope.telegramUserId, update, payloadHash, id]
      );

      if (receipt.rowCount !== 1) {
        const prior = await client.query(
          'SELECT payload_sha256, session_id FROM product_engine_update_receipts WHERE bot_id = $1 AND update_id = $2',
          [scope.botId, update]
        );
        if (prior.rowCount !== 1 || prior.rows[0].payload_sha256 !== payloadHash) {
          throw new Error('Telegram update id was replayed with a different payload');
        }
        const priorSession = prior.rows[0].session_id == null ? null : await client.query(
          `SELECT id, bot_id, project_id, client_id, telegram_user_id,
                flow_key, step_key, status, state, version, expires_at, created_at, updated_at
         FROM product_engine_conversation_sessions
         WHERE id = $1 AND bot_id = $2 AND project_id = $3 AND client_id = $4
           AND telegram_user_id = $5`,
          [prior.rows[0].session_id, scope.botId, scope.projectId, scope.clientId, scope.telegramUserId]
        );
        await client.query('COMMIT');
        return { duplicate: true, session: priorSession?.rows[0] || null };
      }

      const updated = await client.query(
        `UPDATE product_engine_conversation_sessions
         SET flow_key = $7, step_key = $8, state = $9::jsonb,
             status = $10, version = version + 1, expires_at = $11, updated_at = NOW()
         WHERE id = $1 AND bot_id = $2 AND project_id = $3 AND client_id = $4
           AND telegram_user_id = $5 AND version = $6
           AND status = 'active' AND expires_at > NOW()
         RETURNING id, bot_id, project_id, client_id, telegram_user_id,
                   flow_key, step_key, status, state, version, expires_at, created_at, updated_at`,
        [id, scope.botId, scope.projectId, scope.clientId, scope.telegramUserId,
          expectedVersion, flow, step, serializedState, status, expiry.toISOString()]
      );

      if (updated.rowCount !== 1) {
        const current = await client.query(
          `SELECT version, status, expires_at FROM product_engine_conversation_sessions
           WHERE id = $1 AND bot_id = $2 AND project_id = $3 AND client_id = $4
             AND telegram_user_id = $5`,
          [id, scope.botId, scope.projectId, scope.clientId, scope.telegramUserId]
        );
        await client.query(
          `UPDATE product_engine_update_receipts SET state = 'rejected', processed_at = NOW()
           WHERE bot_id = $1 AND update_id = $2`,
          [scope.botId, update]
        );
        await client.query('COMMIT');
        if (!current.rowCount) return { conflict: 'session_not_found' };
        if (current.rows[0].status !== 'active' || new Date(current.rows[0].expires_at) <= clock()) {
          return { conflict: 'session_inactive' };
        }
        return { conflict: 'stale_version', currentVersion: current.rows[0].version };
      }

      let outboxId = null;
      if (event) {
        const queued = await client.query(
          `INSERT INTO product_engine_conversation_outbox
             (session_id, bot_id, project_id, client_id, telegram_user_id, event_type, dedupe_key, payload)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
           ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
          [id, scope.botId, scope.projectId, scope.clientId, scope.telegramUserId,
            event.type, event.dedupeKey, event.payload]
        );
        if (queued.rowCount !== 1) throw new Error('Outbox deduplication key already exists');
        outboxId = queued.rows[0].id;
      }

      await client.query(
        `UPDATE product_engine_update_receipts SET state = 'processed', processed_at = NOW()
         WHERE bot_id = $1 AND update_id = $2`,
        [scope.botId, update]
      );
      await client.query('COMMIT');
      return { duplicate: false, session: updated.rows[0], outboxId };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }

  async function claimOutboxBatch({ workerId, limit = 10, leaseSeconds = 60 } = {}) {
    if (typeof workerId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(workerId)) {
      throw new TypeError('A safe outbox workerId is required');
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new RangeError('Outbox claim limit must be 1-50');
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 3600) {
      throw new RangeError('Outbox leaseSeconds must be 10-3600');
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE product_engine_conversation_outbox
         SET status = 'dead_letter', locked_by = NULL, locked_at = NULL,
             last_error = COALESCE(last_error, 'Maximum delivery attempts exhausted')
         WHERE attempts >= max_attempts
           AND (
             (status = 'pending' AND available_at <= NOW())
             OR (status = 'processing' AND locked_at < NOW() - ($1::int * INTERVAL '1 second'))
           )`,
        [leaseSeconds]
      );
      const candidates = await client.query(
        `SELECT id
         FROM product_engine_conversation_outbox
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
        `UPDATE product_engine_conversation_outbox AS outbox
         SET status = 'processing', attempts = attempts + 1,
             lease_generation = lease_generation + 1,
             locked_by = $2, locked_at = NOW(), last_error = NULL
         FROM clients AS owner
         WHERE outbox.id = ANY($1::bigint[])
           AND owner.id = outbox.client_id
         RETURNING outbox.id, outbox.session_id, outbox.bot_id,
                   outbox.project_id, outbox.client_id,
                   owner.telegram_user_id AS client_telegram_user_id,
                   outbox.telegram_user_id, outbox.event_type,
                   outbox.dedupe_key, outbox.payload, outbox.attempts,
                   outbox.max_attempts, outbox.lease_generation,
                   outbox.locked_by, outbox.locked_at, outbox.available_at`,
        [ids, workerId]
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

  async function renewOutboxLease({ id, workerId, leaseGeneration, leaseSeconds = 60 } = {}) {
    const outboxId = requiredId(id, 'outboxId');
    const generation = requiredId(leaseGeneration, 'leaseGeneration');
    if (typeof workerId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(workerId)) {
      throw new TypeError('A safe outbox workerId is required');
    }
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 3600) {
      throw new RangeError('Outbox leaseSeconds must be 10-3600');
    }
    const result = await pool.query(
      `UPDATE product_engine_conversation_outbox
       SET locked_at = NOW()
       WHERE id = $1 AND status = 'processing'
         AND locked_by = $2 AND lease_generation = $3
         AND locked_at >= NOW() - ($4::int * INTERVAL '1 second')
       RETURNING id`,
      [outboxId, workerId, generation, leaseSeconds]
    );
    return result.rowCount === 1;
  }

  async function completeOutbox({ id, workerId, leaseGeneration, leaseSeconds = 60 } = {}) {
    const outboxId = requiredId(id, 'outboxId');
    const generation = requiredId(leaseGeneration, 'leaseGeneration');
    if (typeof workerId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(workerId)) {
      throw new TypeError('A safe outbox workerId is required');
    }
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 3600) {
      throw new RangeError('Outbox leaseSeconds must be 10-3600');
    }
    const result = await pool.query(
      `UPDATE product_engine_conversation_outbox
       SET status = 'delivered', delivered_at = NOW(),
           locked_by = NULL, locked_at = NULL, last_error = NULL
       WHERE id = $1 AND status = 'processing'
         AND locked_by = $2 AND lease_generation = $3
         AND locked_at >= NOW() - ($4::int * INTERVAL '1 second')
       RETURNING id`,
      [outboxId, workerId, generation, leaseSeconds]
    );
    return result.rowCount === 1;
  }

  async function completeOutboxWithNotification({
    id, workerId, leaseGeneration, leaseSeconds = 60, notificationKind, payload
  } = {}) {
    const outboxId = requiredId(id, 'outboxId');
    const generation = requiredId(leaseGeneration, 'leaseGeneration');
    if (typeof workerId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(workerId)) {
      throw new TypeError('A safe outbox workerId is required');
    }
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 3600) {
      throw new RangeError('Outbox leaseSeconds must be 10-3600');
    }
    if (typeof notificationKind !== 'string' || !/^[a-z][a-z0-9_.-]{1,63}$/.test(notificationKind)) {
      throw new TypeError('notificationKind is invalid');
    }
    const notificationPayload = payload && typeof payload === 'object' && !Array.isArray(payload)
      ? { ...payload, correlationId: payload.correlationId || 'dispatch:' + outboxId }
      : payload;
    const serializedNotification = serializeObject(notificationPayload, 'notification payload');
    const keys = Object.keys(notificationPayload).sort();
    if (keys.join(',') !== 'correlationId,message,resultId,status' ||
        typeof notificationPayload.correlationId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(notificationPayload.correlationId) ||
        typeof notificationPayload.resultId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(notificationPayload.resultId) ||
        !['succeeded', 'rejected', 'needs_customer_action', 'failed'].includes(notificationPayload.status) ||
        typeof notificationPayload.message !== 'string' || !notificationPayload.message.trim() || notificationPayload.message.length > 3500) {
      throw new TypeError('Customer result notification envelope is invalid');
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const completed = await client.query(
        `UPDATE product_engine_conversation_outbox
         SET status = 'delivered', delivered_at = NOW(),
             locked_by = NULL, locked_at = NULL, last_error = NULL
         WHERE id = $1 AND status = 'processing'
           AND locked_by = $2 AND lease_generation = $3
           AND locked_at >= NOW() - ($4::int * INTERVAL '1 second')
         RETURNING id, session_id, bot_id, project_id, client_id, telegram_user_id`,
        [outboxId, workerId, generation, leaseSeconds]
      );
      if (completed.rowCount !== 1) {
        await client.query('ROLLBACK');
        return null;
      }
      const row = completed.rows[0];
      const inserted = await client.query(
        `INSERT INTO product_engine_result_notifications
           (source_dispatch_outbox_id, session_id, bot_id, project_id, client_id,
            telegram_user_id, notification_kind, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         ON CONFLICT (source_dispatch_outbox_id, notification_kind) DO NOTHING
         RETURNING id`,
        [row.id, row.session_id, row.bot_id, row.project_id, row.client_id,
          row.telegram_user_id, notificationKind, serializedNotification]
      );
      let notificationId = inserted.rows[0]?.id || null;
      if (notificationId === null) {
        const existing = await client.query(
          `SELECT id, session_id, bot_id, project_id, client_id, telegram_user_id, payload
           FROM product_engine_result_notifications
           WHERE source_dispatch_outbox_id = $1 AND notification_kind = $2`,
          [row.id, notificationKind]
        );
        if (existing.rowCount !== 1 ||
            String(existing.rows[0].session_id) !== String(row.session_id) ||
            String(existing.rows[0].bot_id) !== String(row.bot_id) ||
            String(existing.rows[0].project_id) !== String(row.project_id) ||
            String(existing.rows[0].client_id) !== String(row.client_id) ||
            String(existing.rows[0].telegram_user_id) !== String(row.telegram_user_id)) {
          throw new Error('Existing result notification conflicts with the dispatch tenant scope');
        }
        notificationId = existing.rows[0].id;
      }
      await client.query('COMMIT');
      return { completed: true, notificationId };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }

  async function failOutbox({
    id, workerId, leaseGeneration, error, retryDelaySeconds = 30, leaseSeconds = 60
  } = {}) {
    const outboxId = requiredId(id, 'outboxId');
    const generation = requiredId(leaseGeneration, 'leaseGeneration');
    if (typeof workerId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(workerId)) {
      throw new TypeError('A safe outbox workerId is required');
    }
    if (!Number.isInteger(retryDelaySeconds) || retryDelaySeconds < 0 || retryDelaySeconds > 86400) {
      throw new RangeError('retryDelaySeconds must be 0-86400');
    }
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 3600) {
      throw new RangeError('Outbox leaseSeconds must be 10-3600');
    }
    const message = safeErrorSummary(error, 'Outbox delivery failed');
    const result = await pool.query(
      `UPDATE product_engine_conversation_outbox
       SET status = CASE WHEN attempts >= max_attempts THEN 'dead_letter' ELSE 'pending' END,
           available_at = CASE WHEN attempts >= max_attempts THEN available_at
                               ELSE NOW() + ($5::int * INTERVAL '1 second') END,
           locked_by = NULL, locked_at = NULL, last_error = $4
       WHERE id = $1 AND status = 'processing'
         AND locked_by = $2 AND lease_generation = $3
         AND locked_at >= NOW() - ($6::int * INTERVAL '1 second')
       RETURNING id, status, attempts, max_attempts`,
      [outboxId, workerId, generation, message, retryDelaySeconds, leaseSeconds]
    );
    return result.rows[0] || null;
  }

  return Object.freeze({ resolveBotScope, getSession, createSession, createSessionFromUpdate, transitionFromUpdate, claimOutboxBatch, renewOutboxLease, completeOutbox, completeOutboxWithNotification, failOutbox });
}

module.exports = {
  createProductEngineConversationRepository,
  validateScope,
  validateKey,
  requiredId,
  requiredUpdateId
};
