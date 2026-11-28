'use strict';

const { randomUUID } = require('node:crypto');
const { safeErrorSummary } = require('./lib/safe-error-summary');

const DEFAULT_CAPACITY = 25;
const DEFAULT_LEASE_SECONDS = 90;

function createConversationServerValueResolver({ pool } = {}) {
  if (!pool || typeof pool.query !== 'function') {
    throw new TypeError('A PostgreSQL query interface is required for conversation references');
  }
  return async ({ scope, schema, answers = {}, serverContext = {} } = {}) => {
    const required = (schema?.fields || [])
      .filter(field => field.source === 'server' && field.required !== false);
    if (!required.length) return {};

    const projectId = String(scope?.projectId || '');
    const clientId = String(scope?.clientId || '');
    const telegramUserId = String(scope?.telegramUserId || '');
    const botId = String(scope?.botId || '');

    if (schema.productKey === 'media' && schema.action === 'view_details' &&
        required.length === 1 && required[0].name === 'itemId') {
      if (!/^\\d{1,20}$/.test(projectId) || !/^\\d{1,20}$/.test(clientId) ||
          !/^\\d{1,20}$/.test(telegramUserId) || !/^\\d{1,20}$/.test(botId)) {
        throw new TypeError('Verified media customer scope is required');
      }
      const beforeDispatch = serverContext.phase === 'before_dispatch';
      const requestedItemId = String(beforeDispatch
        ? serverContext.previousServerValues?.itemId || ''
        : serverContext.itemId || '');
      const territory = beforeDispatch ? String(answers.territory || '').toUpperCase() : null;
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(requestedItemId) ||
          (territory !== null && !/^[A-Z]{2}$/.test(territory))) {
        throw new TypeError('A valid selected media item and territory are required');
      }
      const found = await pool.query(`
        SELECT a.item_code AS "itemId"
        FROM media_assets a
        JOIN media_sources s
          ON s.project_id = a.project_id
         AND s.client_id = a.client_id
         AND s.source_code = a.source_code
        JOIN telegram_bots b
          ON b.id = $4
         AND b.project_id = a.project_id
         AND b.client_id = a.client_id
         AND b.active = TRUE
        JOIN clients c ON c.id = a.client_id AND c.telegram_user_id = $3
        WHERE a.project_id = $1
          AND a.client_id = $2
          AND a.item_code = $5
          AND a.is_active = TRUE
          AND a.expires_at > NOW()
          AND s.status = 'approved'
          AND s.rights_basis = ANY(ARRAY['owned','licensed','customer_authorized']::text[])
          AND s.rights_reference IS NOT NULL
          AND length(btrim(s.rights_reference)) > 0
          AND cardinality(s.allowed_territories) > 0
          AND (s.valid_from IS NULL OR s.valid_from <= NOW())
          AND (s.valid_until IS NULL OR s.valid_until > NOW())
          AND ($6::text IS NULL OR $6 = ANY(s.allowed_territories))
        LIMIT 1
      `, [projectId, clientId, telegramUserId, botId, requestedItemId, territory]);
      if (found.rowCount !== 1) {
        throw new Error('Selected media item is unavailable, outside approved rights, or belongs to another project');
      }
      return { itemId: String(found.rows[0].itemId) };
    }

    if (schema.productKey === 'media' && schema.action === 'request_access' &&
        required.length === 2 &&
        required.some(field => field.name === 'itemId') &&
        required.some(field => field.name === 'sourceId')) {
      if (!/^\d{1,20}$/.test(projectId) || !/^\d{1,20}$/.test(clientId) ||
          !/^\d{1,20}$/.test(telegramUserId) || !/^\d{1,20}$/.test(botId)) {
        throw new TypeError('Verified media customer scope is required');
      }
      const beforeDispatch = serverContext.phase === 'before_dispatch';
      const requestedItemId = String(beforeDispatch
        ? serverContext.previousServerValues?.itemId || ''
        : serverContext.itemId || '');
      const previousSourceId = beforeDispatch
        ? String(serverContext.previousServerValues?.sourceId || '')
        : '';
      const territory = beforeDispatch
        ? String(answers.territory || '').toUpperCase()
        : null;
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(requestedItemId) ||
          (beforeDispatch && !/^[A-Za-z0-9_-]{1,100}$/.test(previousSourceId)) ||
          (territory !== null && !/^[A-Z]{2}$/.test(territory))) {
        throw new TypeError('A valid selected media item and territory are required');
      }
      const found = await pool.query(`
        SELECT a.item_code AS "itemId", a.source_code AS "sourceId"
        FROM media_assets a
        JOIN media_sources s
          ON s.project_id = a.project_id
         AND s.client_id = a.client_id
         AND s.source_code = a.source_code
        JOIN telegram_bots b
          ON b.id = $4
         AND b.project_id = a.project_id
         AND b.client_id = a.client_id
         AND b.active = TRUE
        WHERE a.project_id = $1
          AND a.client_id = $2
          AND a.item_code = $3
          AND ($5::text IS NULL OR a.source_code = $5)
          AND a.is_active = TRUE
          AND a.expires_at > NOW()
          AND s.status = 'approved'
          AND s.rights_basis = ANY(ARRAY['owned','licensed','customer_authorized']::text[])
          AND s.rights_reference IS NOT NULL
          AND length(btrim(s.rights_reference)) > 0
          AND cardinality(s.allowed_territories) > 0
          AND (s.valid_from IS NULL OR s.valid_from <= NOW())
          AND (s.valid_until IS NULL OR s.valid_until > NOW())
          AND ($6::text IS NULL OR $6 = ANY(s.allowed_territories))
        LIMIT 1
      `, [projectId, clientId, requestedItemId, botId, previousSourceId || null, territory]);
      if (found.rowCount !== 1) {
        throw new Error('Selected media item is unavailable, outside approved rights, or belongs to another project');
      }
      return {
        itemId: String(found.rows[0].itemId),
        sourceId: String(found.rows[0].sourceId)
      };
    }

    if (schema.productKey === 'store' && schema.action === 'request_checkout_quote' &&
        required.length === 1 && required[0].name === 'items') {
      if (!/^\d{1,20}$/.test(projectId) || !/^\d{1,20}$/.test(clientId) ||
          !/^\d{1,20}$/.test(telegramUserId) || !/^\d{1,20}$/.test(botId)) {
        throw new TypeError('Verified Store customer scope is required to load the cart');
      }
      const cart = await pool.query(`
        SELECT cart.items
        FROM store_customer_carts cart
        JOIN telegram_bots b
          ON b.id = $4 AND b.project_id = cart.project_id
         AND b.client_id = cart.client_id AND b.active = TRUE
        WHERE cart.project_id = $1 AND cart.client_id = $2
          AND cart.telegram_user_id = $3 AND cart.bot_id = $4
        LIMIT 1
      `, [projectId, clientId, telegramUserId, botId]);
      const items = cart.rowCount ? cart.rows[0].items : [];
      if (!Array.isArray(items) || items.length < 1 || items.length > 20) {
        throw new Error('Store cart is empty or invalid');
      }
      const seen = new Set();
      const normalized = items.map(item => {
        const productId = String(item?.productId || '');
        const quantity = Number(item?.quantity);
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(productId) || seen.has(productId) ||
            !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
          throw new Error('Store cart contains an invalid item');
        }
        seen.add(productId);
        return { productId, quantity };
      });
      return { items: normalized };
    }

    const orderActions = new Set([
      'confirm_checkout', 'create_payment', 'cancel_order', 'track_order'
    ]);
    if (schema.productKey !== 'store' || !orderActions.has(schema.action) ||
        required.length !== 1 || required[0].name !== 'orderId') {
      throw new Error('No trusted resolver is configured for required references: ' +
        required.map(field => field.name).join(', '));
    }

    const requestedOrderId = String(serverContext.orderId || serverContext.previousServerValues?.orderId || '');
    if (!/^\d{1,20}$/.test(projectId) || !/^\d{1,20}$/.test(clientId) ||
        !/^\d{1,20}$/.test(telegramUserId) || !/^\d{1,20}$/.test(botId) ||
        !/^\d{1,20}$/.test(requestedOrderId)) {
      throw new TypeError('A valid Store order reference and verified customer scope are required');
    }

    const allowedStatuses = {
      confirm_checkout: ['quoted'],
      create_payment: ['awaiting_payment'],
      cancel_order: ['awaiting_payment', 'payment_failed'],
      track_order: null
    }[schema.action];
    const found = await pool.query(`
      SELECT r.id
      FROM product_engine_records r
      JOIN telegram_bots b
        ON b.id = $5
       AND b.project_id = r.project_id
       AND b.client_id = r.client_id
       AND b.active = TRUE
      WHERE r.id = $1
        AND r.project_id = $2
        AND r.client_id = $3
        AND r.product_key = 'store'
        AND r.record_type = 'store_order'
        AND r.payload->>'customerTelegramUserId' = $4
        AND ($6::text[] IS NULL OR r.status = ANY($6::text[]))
      LIMIT 1
    `, [requestedOrderId, projectId, clientId, telegramUserId, botId, allowedStatuses]);
    if (!found.rowCount) {
      throw new Error('Store order is unavailable, not in the required state, or belongs to another Telegram customer');
    }
    return { orderId: String(found.rows[0].id) };
  };
}

async function claimNextBot(pool, workerId, leaseSeconds = DEFAULT_LEASE_SECONDS, requestedBotId = null) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const candidate = await client.query(`
      SELECT b.id
      FROM telegram_bots b
      LEFT JOIN bot_runtime_status s ON s.bot_id = b.id
      WHERE b.active = TRUE
        AND b.update_transport = 'polling'
        AND NULLIF(REGEXP_REPLACE(b.token_ciphertext, '[[:space:]]', '', 'g'), '') IS NOT NULL
        AND NULLIF(REGEXP_REPLACE(b.token_iv, '[[:space:]]', '', 'g'), '') IS NOT NULL
        AND NULLIF(REGEXP_REPLACE(b.token_auth_tag, '[[:space:]]', '', 'g'), '') IS NOT NULL
        AND ($2::bigint IS NULL OR b.id = $2::bigint)
        AND EXISTS (
          SELECT 1
          FROM client_projects p
          JOIN project_specs s
            ON s.project_id = p.id AND s.status = 'approved'
          JOIN project_release_candidates r
            ON r.project_id = p.id
           AND r.spec_version = s.version
           AND r.status = 'approved'
          JOIN project_deployment_authorizations a
            ON a.release_id = r.id AND a.status = 'authorized'
          WHERE p.id = b.project_id
            AND p.client_id = b.client_id
            AND p.status = 'spec_approved'
            AND s.version = (
              SELECT MAX(latest.version)
              FROM project_specs latest
              WHERE latest.project_id = p.id AND latest.status = 'approved'
            )
        )
        AND (
          s.bot_id IS NULL
          OR s.status IN ('unknown', 'stopped', 'error')
          OR s.last_heartbeat_at IS NULL
          OR s.last_heartbeat_at < NOW() - ($1::int * INTERVAL '1 second')
        )
      ORDER BY b.id ASC
      FOR UPDATE OF b SKIP LOCKED
      LIMIT 1
    `, [leaseSeconds, requestedBotId]);
    if (!candidate.rowCount) {
      await client.query('COMMIT');
      return null;
    }
    const botId = String(candidate.rows[0].id);
    const claimResult = await client.query(`
      INSERT INTO bot_runtime_status
        (bot_id, status, worker_id, last_heartbeat_at, lease_generation, updated_at)
      VALUES ($1, 'starting', $2, NOW(), 1, NOW())
      ON CONFLICT (bot_id) DO UPDATE SET
        status = 'starting',
        worker_id = EXCLUDED.worker_id,
        last_heartbeat_at = NOW(),
        last_error_code = NULL,
        last_error_message = NULL,
        lease_generation = bot_runtime_status.lease_generation + 1,
        updated_at = NOW()
      RETURNING lease_generation
    `, [botId, workerId]);
    await client.query('COMMIT');
    return { botId, leaseGeneration: claimResult.rows[0].lease_generation };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    client.release();
  }
}

function createCustomerBotWorker({
  pool,
  runtime,
  workerId = randomUUID(),
  capacity = DEFAULT_CAPACITY,
  leaseSeconds = DEFAULT_LEASE_SECONDS,
  pollIntervalMs = 3000,
  botReadyTimeoutMs = 30000,
  botReadyPollMs = 1000,
  logger = console,
  conversationOutboxWorker = null,
  resultNotificationWorker = null
}) {
  if (!pool || typeof pool.connect !== 'function') throw new TypeError('PostgreSQL pool is required');
  if (!runtime || typeof runtime.startClaimedBot !== 'function') throw new TypeError('Fenced bot runtime is required');
  if (conversationOutboxWorker !== null &&
      (!conversationOutboxWorker || typeof conversationOutboxWorker.processBatch !== 'function')) {
    throw new TypeError('Conversation outbox worker must expose processBatch()');
  }
  if (resultNotificationWorker !== null &&
      (!resultNotificationWorker || typeof resultNotificationWorker.processBatch !== 'function')) {
    throw new TypeError('Result notification worker must expose processBatch()');
  }
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100) throw new RangeError('capacity must be between 1 and 100');
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < 30) throw new RangeError('leaseSeconds must be at least 30 seconds');
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 500) throw new RangeError('pollIntervalMs must be at least 500ms');
  if (!Number.isInteger(botReadyTimeoutMs) || botReadyTimeoutMs < 1000) throw new RangeError('botReadyTimeoutMs must be at least 1000ms');
  if (!Number.isInteger(botReadyPollMs) || botReadyPollMs < 100) throw new RangeError('botReadyPollMs must be at least 100ms');

  let stopping = false;
  let loopPromise = null;

  async function claimNextCommand() {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(`
        SELECT c.id, c.bot_id, c.action, c.target_worker_id, c.auto_remediation_attempt_id
        FROM bot_runtime_commands c
        WHERE (
            c.status = 'queued'
            OR (c.status = 'processing' AND (c.claimed_at IS NULL OR c.claimed_at < NOW() - ($2::int * INTERVAL '1 second')))
          )
          AND (
            c.target_worker_id IS NULL
            OR c.target_worker_id = $1
            OR NOT EXISTS (
              SELECT 1 FROM bot_runtime_status owner_status
              WHERE owner_status.bot_id = c.bot_id
                AND owner_status.worker_id = c.target_worker_id
                AND owner_status.last_heartbeat_at >= NOW() - ($2::int * INTERVAL '1 second')
            )
          )
        ORDER BY c.id ASC
        FOR UPDATE OF c SKIP LOCKED
        LIMIT 1
      `, [workerId, leaseSeconds]);
      if (!result.rowCount) {
        await client.query('COMMIT');
        return null;
      }
      const command = result.rows[0];
      await client.query(`
        UPDATE bot_runtime_commands
        SET status = 'processing', claimed_by = $2, claimed_at = NOW(), attempts = attempts + 1
        WHERE id = $1
      `, [command.id, workerId]);
      await client.query(`
        UPDATE bot_auto_remediation_attempts
        SET status = 'processing', started_at = COALESCE(started_at, NOW())
        WHERE id = (
          SELECT auto_remediation_attempt_id
          FROM bot_runtime_commands WHERE id = $1
        ) AND status = 'queued'
      `, [command.id]);
      await client.query('COMMIT');
      return command;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }

  async function processNextCommand() {
    const command = await claimNextCommand();
    if (!command) return false;
    const botId = String(command.bot_id);
    let commandLeaseLost = false;
    let commandStartAttempted = false;
    let commandClaimedBotId = null;
    let commandClaimedGeneration = null;
    let commandHeartbeatBusy = false;
    let commandHeartbeatPromise = Promise.resolve();
    const commandHeartbeatIntervalMs = Math.max(1000, Math.floor(leaseSeconds * 1000 / 3));
    const commandHeartbeat = setInterval(() => {
      if (commandHeartbeatBusy || commandLeaseLost) return;
      commandHeartbeatBusy = true;
      commandHeartbeatPromise = (async () => {
        try {
          const renewed = await pool.query(`
            UPDATE bot_runtime_commands
            SET claimed_at = NOW()
            WHERE id = $1 AND claimed_by = $2 AND status = 'processing'
              AND claimed_at >= NOW() - ($3::int * INTERVAL '1 second')
            RETURNING id
          `, [command.id, workerId, leaseSeconds]);
          if (!renewed.rowCount) commandLeaseLost = true;
        } catch (error) {
          commandLeaseLost = true;
          logger.error('Could not renew manager command lease ' + command.id + ': ' + safeErrorSummary(error, 'Manager command lease renewal failed'));
        } finally {
          commandHeartbeatBusy = false;
        }
      })();
    }, commandHeartbeatIntervalMs);
    if (typeof commandHeartbeat.unref === 'function') commandHeartbeat.unref();

    async function assertCommandLease() {
      if (commandLeaseLost) {
        const error = new Error('Manager command lease was lost; refusing further bot actions');
        error.code = 'MANAGER_COMMAND_LEASE_LOST';
        throw error;
      }
      const ownership = await pool.query(
        `SELECT id FROM bot_runtime_commands
         WHERE id = $1 AND claimed_by = $2 AND status = 'processing'
           AND claimed_at >= NOW() - ($3::int * INTERVAL '1 second')`,
        [command.id, workerId, leaseSeconds]
      );
      if (!ownership.rowCount) {
        commandLeaseLost = true;
        const error = new Error('Manager command lease is no longer owned; refusing further bot actions');
        error.code = 'MANAGER_COMMAND_LEASE_LOST';
        throw error;
      }
    }

    try {
      await assertCommandLease();
      if (command.action === 'stop' || command.action === 'restart') {
        const stopOwner = await pool.query(`
          SELECT worker_id, lease_generation
          FROM bot_runtime_status
          WHERE bot_id = $1
        `, [botId]);
        if (stopOwner.rowCount === 1) {
          if (typeof runtime.stopBotByLease !== 'function') {
            throw new Error('Lease-fenced stop operation is unavailable; refusing an unscoped stop');
          }
          const stopResult = await runtime.stopBotByLease(botId, stopOwner.rows[0].lease_generation);
          if (stopResult?.skipped) {
            throw new Error('Manager stop was not applied because the bot runtime lease changed: ' +
              String(stopResult.reason || 'lease_not_current'));
          }
        }
        await assertCommandLease();
        if (stopOwner.rowCount === 1) {
          const stopped = await pool.query(`
            UPDATE bot_runtime_status
            SET status = 'stopped', worker_id = NULL,
                last_heartbeat_at = NOW(), updated_at = NOW()
            WHERE bot_id = $1
              AND worker_id IS NOT DISTINCT FROM $5
              AND lease_generation = $6
              AND (worker_id = $2 OR worker_id = $3
                OR last_heartbeat_at < NOW() - ($4::int * INTERVAL '1 second')
                OR worker_id IS NULL)
          `, [botId, workerId, command.target_worker_id, leaseSeconds,
            stopOwner.rows[0].worker_id, stopOwner.rows[0].lease_generation]);
          if (stopped.rowCount !== 1) {
            throw new Error('Manager stop was not applied because the runtime is still owned by another live worker or its lease changed');
          }
        }
      }
      if (command.action === 'start' || command.action === 'restart') {
        await assertCommandLease();
        const claim = await claimNextBot(pool, workerId, leaseSeconds, botId);
        if (claim) {
          const claimedBotId = claim.botId;
          commandClaimedBotId = claimedBotId;
          commandClaimedGeneration = claim.leaseGeneration;
          await assertCommandLease();
          commandStartAttempted = true;
          await runtime.startClaimedBot(claimedBotId, claim.leaseGeneration, leaseSeconds);
          await assertCommandLease();
          if (command.auto_remediation_attempt_id) {
            const deadline = Date.now() + botReadyTimeoutMs;
            let healthy = false;
            while (Date.now() < deadline) {
              await assertCommandLease();
              const statusResult = await pool.query(`
                SELECT status, worker_id, last_heartbeat_at, lease_generation
                FROM bot_runtime_status
                WHERE bot_id = $1
              `, [botId]);
              const status = statusResult.rows[0];
              const heartbeatAt = status?.last_heartbeat_at
                ? new Date(status.last_heartbeat_at).getTime()
                : 0;
              healthy = status?.status === 'running' &&
                status.worker_id === workerId &&
                String(status.lease_generation) === String(commandClaimedGeneration) &&
                heartbeatAt > 0 &&
                Date.now() - heartbeatAt <= leaseSeconds * 1000;
              if (healthy) break;
              await new Promise(resolve => setTimeout(resolve, botReadyPollMs));
            }
            if (!healthy) {
              if (commandClaimedGeneration !== null && commandClaimedGeneration !== undefined) {
                if (typeof runtime.stopBotByLease !== 'function') {
                  throw new Error('Lease-fenced stop operation is unavailable; refusing an unscoped automatic-remediation stop');
                }
                await runtime.stopBotByLease(commandClaimedBotId, commandClaimedGeneration);
              }
              throw new Error('Automatic restart did not reach a healthy running state before timeout');
            }
          }
        } else {
          const owner = await pool.query(
            'SELECT worker_id, last_heartbeat_at, lease_generation FROM bot_runtime_status WHERE bot_id = $1',
            [botId]
          );
          const status = owner.rows[0];
          const ownedHere = status?.worker_id === workerId;
          const ownerFresh = status?.last_heartbeat_at &&
            Date.now() - new Date(status.last_heartbeat_at).getTime() < leaseSeconds * 1000;
          if (ownedHere && ownerFresh) {
            await assertCommandLease();
            commandClaimedBotId = botId;
            commandClaimedGeneration = status.lease_generation;
            commandStartAttempted = true;
            await runtime.startClaimedBot(botId, status.lease_generation, leaseSeconds);
            await assertCommandLease();
          } else {
            throw new Error('تعذر حجز البوت بأمان؛ قد يكون عاملاً آخر يملكه حالياً.');
          }
        }
      }
      clearInterval(commandHeartbeat);
      await commandHeartbeatPromise;
      await assertCommandLease();
      const completed = await pool.query(`
        WITH completed_command AS (
          UPDATE bot_runtime_commands
          SET status = 'completed', processed_at = NOW(), error_message = NULL
          WHERE id = $1 AND claimed_by = $2 AND status = 'processing'
            AND claimed_at >= NOW() - ($3::int * INTERVAL '1 second')
          RETURNING auto_remediation_attempt_id
        ),
        completed_attempt AS (
          UPDATE bot_auto_remediation_attempts
          SET status = 'succeeded', finished_at = NOW(), error_message = NULL
          WHERE id = (SELECT auto_remediation_attempt_id FROM completed_command)
            AND status IN ('queued','processing')
          RETURNING id
        )
        SELECT auto_remediation_attempt_id FROM completed_command
      `, [command.id, workerId, leaseSeconds]);
      if (!completed.rowCount) throw new Error('Manager command lease was lost before completion');
      logger.log('Processed manager command ' + command.action + ' for bot ' + botId);
    } catch (error) {
      clearInterval(commandHeartbeat);
      await commandHeartbeatPromise;
      if (error.code === 'MANAGER_COMMAND_LEASE_LOST' && commandStartAttempted && commandClaimedBotId) {
        try {
          if (typeof runtime.stopBotByLease !== 'function') {
            throw new Error('Lease-fenced stop operation is unavailable; refusing an unscoped stop');
          }
          await runtime.stopBotByLease(commandClaimedBotId, commandClaimedGeneration);
        } catch (stopError) {
          logger.error('Could not stop stale manager-started bot ' + commandClaimedBotId + ': ' + safeErrorSummary(stopError, 'Stale manager bot stop failed'));
        }
      } else if (error.code === 'MANAGER_COMMAND_LEASE_LOST' && commandClaimedBotId) {
        await pool.query(`
          UPDATE bot_runtime_status
          SET status = 'stopped', worker_id = NULL,
              last_heartbeat_at = NOW(), updated_at = NOW()
          WHERE bot_id = $1 AND worker_id = $2 AND status = 'starting'
            AND lease_generation = $3
        `, [commandClaimedBotId, workerId, commandClaimedGeneration]);
      }
      const failed = await pool.query(`
        WITH failed_command AS (
          UPDATE bot_runtime_commands
          SET status = 'failed', processed_at = NOW(), error_message = $3
          WHERE id = $1 AND claimed_by = $2 AND status = 'processing'
            AND claimed_at >= NOW() - ($4::int * INTERVAL '1 second')
          RETURNING auto_remediation_attempt_id
        ),
        failed_attempt AS (
          UPDATE bot_auto_remediation_attempts
          SET status = 'failed', finished_at = NOW(), error_message = $3
          WHERE id = (SELECT auto_remediation_attempt_id FROM failed_command)
            AND status IN ('queued','processing')
          RETURNING id
        )
        SELECT auto_remediation_attempt_id FROM failed_command
      `, [command.id, workerId, safeErrorSummary(error, 'Manager command failed'), leaseSeconds]);
      if (failed.rowCount) logger.error('Manager command failed for bot ' + botId + ': ' + safeErrorSummary(error, 'Manager command failed'));
      else logger.error('Manager command ' + command.id + ' was no longer owned by worker ' + workerId + '; stale result ignored');
    } finally {
      clearInterval(commandHeartbeat);
      await commandHeartbeatPromise;
    }
    return true;
  }

  async function runOnce() {
    const commandProcessed = await processNextCommand();
    const outboxBatch = conversationOutboxWorker
      ? await conversationOutboxWorker.processBatch()
      : null;
    const notificationBatch = resultNotificationWorker
      ? await resultNotificationWorker.processBatch()
      : null;
    if (commandProcessed || Number(outboxBatch?.claimed || 0) > 0 ||
        Number(notificationBatch?.claimed || 0) > 0) return true;
    const snapshot = runtime.getRuntimeSnapshot();
    const owned = snapshot.filter(item => item.status !== 'stopped' && item.status !== 'error' && item.status !== 'conflict' && item.status !== 'unauthorized').length;
    if (owned >= capacity) return false;

    const claim = await claimNextBot(pool, workerId, leaseSeconds);
    if (!claim) return false;
    const { botId, leaseGeneration } = claim;
    try {
      await runtime.startClaimedBot(botId, leaseGeneration, leaseSeconds);
      logger.log('Customer bot assigned to worker ' + workerId + ': ' + botId);
      return true;
    } catch (error) {
      await pool.query(`
        UPDATE bot_runtime_status
        SET status = 'error', worker_id = $2,
            last_error_code = 'WORKER_START_FAILED',
            last_error_message = $3,
            last_heartbeat_at = NOW(), updated_at = NOW()
        WHERE bot_id = $1 AND worker_id = $2 AND lease_generation = $4
      `, [botId, workerId, safeErrorSummary(error, 'Customer bot startup failed'), leaseGeneration]);
      logger.error('Could not start customer bot ' + botId + ': ' + safeErrorSummary(error, 'Customer bot startup failed'));
      return true;
    }
  }

  async function publishWorkerHeartbeat(status) {
    await pool.query(`
      INSERT INTO bot_worker_status (worker_id, status, capacity, last_heartbeat_at, started_at, stopped_at)
      VALUES ($1, $2, $3, NOW(), CASE WHEN $2 = 'running' THEN NOW() ELSE NULL END,
        CASE WHEN $2 = 'stopped' THEN NOW() ELSE NULL END)
      ON CONFLICT (worker_id) DO UPDATE SET
        status = EXCLUDED.status,
        capacity = EXCLUDED.capacity,
        last_heartbeat_at = NOW(),
        started_at = CASE WHEN EXCLUDED.status = 'running' AND bot_worker_status.status <> 'running'
          THEN NOW() ELSE bot_worker_status.started_at END,
        stopped_at = CASE WHEN EXCLUDED.status = 'stopped' THEN NOW() ELSE NULL END,
        updated_at = NOW()
    `, [workerId, status, capacity]);
  }

  async function run() {
    try {
      await publishWorkerHeartbeat('running');
      while (!stopping) {
        try {
          await publishWorkerHeartbeat('running');
        const didWork = await runOnce();
        if (!didWork && !stopping) await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
      } catch (error) {
        logger.error('Customer bot worker loop error:', safeErrorSummary(error, 'Customer bot worker loop failed'));
        if (!stopping) await new Promise(resolve => setTimeout(resolve, Math.max(pollIntervalMs, 5000)));
        }
      }
    } finally {
      try { await publishWorkerHeartbeat('stopped'); }
      catch (error) { logger.error('Could not publish worker shutdown status:', safeErrorSummary(error, 'Worker heartbeat publish failed')); }
    }
  }

  return {
    workerId,
    runOnce,
    start() {
      if (loopPromise) return loopPromise;
      stopping = false;
      loopPromise = run().finally(() => { loopPromise = null; });
      return loopPromise;
    },
    async stop() {
      stopping = true;
      if (loopPromise) {
        // Wake a sleeping poll loop; its bounded delay is at most 5 seconds.
        await loopPromise;
      }
      await runtime.stopBotRuntime();
    }
  };
}

async function main() {
  if (process.env.CUSTOMER_BOT_WORKER_ENABLED !== 'YES') {
    throw new Error('Set CUSTOMER_BOT_WORKER_ENABLED=YES only on a dedicated test/worker service');
  }
  const databaseUrl = require('./database-config').getDatabaseUrl(process.env);
  const { getPostgresSslConfig } = require('./postgres-ssl');
  const { Pool } = require('pg');
  const { decryptToken } = require('./db');
  const { createCustomerBot } = require('./customer-bot');
  const { createBotRuntime } = require('./bot-runtime');
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: getPostgresSslConfig(),
    max: Number(process.env.WORKER_DB_POOL_MAX || 3),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
  });
  const workerId = process.env.CUSTOMER_BOT_WORKER_ID || randomUUID();
  let worker = null;
  const { createProductEngineTelegramRuntime } = require('./product-engine-telegram-runtime');
  const productEngineTelegramRuntime = createProductEngineTelegramRuntime({
    pool,
    adminId: process.env.ADMIN_TELEGRAM_ID,
    decryptBotToken: decryptToken,
    resolveConversationServerValues: createConversationServerValueResolver({ pool })
  });
  const conversationOutboxWorker = productEngineTelegramRuntime.createConversationOutboxWorker({
    workerId: 'conversation-outbox:' + workerId,
    batchSize: Number(process.env.PRODUCT_ENGINE_OUTBOX_BATCH_SIZE || 5),
    leaseSeconds: Number(process.env.PRODUCT_ENGINE_OUTBOX_LEASE_SECONDS || 60)
  });
  const resultNotificationWorker = productEngineTelegramRuntime.createResultNotificationWorker({
    workerId: 'result-notification:' + workerId,
    batchSize: Number(process.env.PRODUCT_ENGINE_NOTIFICATION_BATCH_SIZE || 10),
    leaseSeconds: Number(process.env.PRODUCT_ENGINE_NOTIFICATION_LEASE_SECONDS || 60)
  });
  const runtime = createBotRuntime({
    pool,
    decryptToken,
    createCustomerBot,
    workerId,
    heartbeatIntervalMs: Math.max(1000, Math.floor(Number(process.env.CUSTOMER_BOT_LEASE_SECONDS || DEFAULT_LEASE_SECONDS) * 1000 / 3)),
    maxBots: Number(process.env.CUSTOMER_BOT_WORKER_CAPACITY || DEFAULT_CAPACITY),
    productEngineTelegramRuntime,
    manageProductEngineWorkers: false,
    onStatusPersistError: error => {
      console.error('WORKER LEASE HEARTBEAT LOST; stopping owned bots:', safeErrorSummary(error, 'Worker lease heartbeat failed'));
      if (worker) void worker.stop();
      else void runtime.stopBotRuntime();
    }
  });
  worker = createCustomerBotWorker({
    pool,
    runtime,
    workerId,
    capacity: Number(process.env.CUSTOMER_BOT_WORKER_CAPACITY || DEFAULT_CAPACITY),
    leaseSeconds: Number(process.env.CUSTOMER_BOT_LEASE_SECONDS || DEFAULT_LEASE_SECONDS),
    pollIntervalMs: Number(process.env.CUSTOMER_BOT_WORKER_POLL_MS || 3000),
    conversationOutboxWorker,
    resultNotificationWorker
  });
  let stopping = false;
  const shutdown = async signal => {
    if (stopping) return;
    stopping = true;
    console.log('Customer bot worker stopping:', signal);
    try { await worker.stop(); } finally { await pool.end(); }
  };
  process.once('SIGTERM', () => shutdown('SIGTERM').catch(error => {
    console.error('Worker shutdown error:', safeErrorSummary(error, 'Worker shutdown failed'));
    process.exitCode = 1;
  }));
  process.once('SIGINT', () => shutdown('SIGINT').catch(error => {
    console.error('Worker shutdown error:', safeErrorSummary(error, 'Worker shutdown failed'));
    process.exitCode = 1;
  }));
  console.log('Customer bot worker started:', workerId, 'capacity:', worker.capacity || process.env.CUSTOMER_BOT_WORKER_CAPACITY || DEFAULT_CAPACITY);
  await worker.start();
}

if (require.main === module) {
  main().catch(error => {
    console.error('CUSTOMER BOT WORKER STARTUP FAILED:', safeErrorSummary(error, 'Customer bot worker startup failed'));
    process.exitCode = 1;
  });
}

module.exports = { claimNextBot, createCustomerBotWorker, createConversationServerValueResolver, main };
