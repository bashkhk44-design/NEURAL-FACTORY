'use strict';

const { claimNextBot } = require('./customer-bot-worker');
const { createProductEngineWorkerSupervisor } = require('./product-engine-worker-supervisor');
const { safeErrorSummary } = require('./lib/safe-error-summary');

const DEFAULT_MAX_BOTS = 100;

function createBotRuntime({
  pool,
  decryptToken,
  createCustomerBot,
  productEngineTelegramRuntime = null,
  manageProductEngineWorkers = true,
  productEngineWorkerPollIntervalMs = 1000,
  productEngineWorkerErrorRetryMs = 5000,
  logger = console,
  maxBots = DEFAULT_MAX_BOTS,
  heartbeatIntervalMs = 30000,
  authorizationCheckIntervalMs = 30000,
  workerId = String(process.pid),
  onStatusPersistError = null
}) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('PostgreSQL pool is required');
  if (typeof decryptToken !== 'function') throw new TypeError('decryptToken(record) is required');
  if (typeof createCustomerBot !== 'function') throw new TypeError('createCustomerBot(record, token) is required');
  if (!Number.isInteger(maxBots) || maxBots < 1) throw new RangeError('maxBots must be a positive integer');
  if (!Number.isInteger(authorizationCheckIntervalMs) || authorizationCheckIntervalMs < 1000) {
    throw new RangeError('authorizationCheckIntervalMs must be at least 1000ms');
  }

  if (productEngineTelegramRuntime !== null &&
      (typeof productEngineTelegramRuntime.createConversationOutboxWorker !== 'function' ||
       typeof productEngineTelegramRuntime.createResultNotificationWorker !== 'function')) {
    throw new TypeError('A complete product-engine Telegram runtime is required');
  }
  const runningBots = new Map();
  const botOperationTails = new Map();
  const productEngineWorkerSupervisor = productEngineTelegramRuntime && manageProductEngineWorkers
    ? createProductEngineWorkerSupervisor({
        runtime: productEngineTelegramRuntime,
        workerId: String(workerId),
        pollIntervalMs: productEngineWorkerPollIntervalMs,
        errorRetryMs: productEngineWorkerErrorRetryMs,
        logger
      })
    : null;

  async function withBotOperationLock(botId, operation) {
    const id = String(botId);
    const previous = botOperationTails.get(id) || Promise.resolve();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const tail = previous.then(() => gate);
    botOperationTails.set(id, tail);
    await previous;
    try { return await operation(); }
    finally {
      release();
      if (botOperationTails.get(id) === tail) botOperationTails.delete(id);
    }
  }

  let runtimeStopping = false;
  let warnedStatusTable = false;
  let statusPersistenceFailureNotified = false;

  async function persistStatus(state) {
    const leaseGeneration = state.leaseGeneration;
    const leaseSeconds = state.leaseSeconds || 90;
    try {
      if (leaseGeneration === null || leaseGeneration === undefined) {
        const error = new Error('Customer bot runtime cannot persist status without a fencing lease');
        error.code = 'BOT_RUNTIME_LEASE_LOST';
        throw error;
      }
      const result = await pool.query(`
        UPDATE bot_runtime_status
        SET status = $2,
            last_started_at = CASE WHEN $2 = 'starting' THEN NOW() ELSE last_started_at END,
            last_heartbeat_at = NOW(),
            last_error_code = $4,
            last_error_message = $5,
            restart_count = restart_count + CASE WHEN $2 = 'starting' THEN 1 ELSE 0 END,
            updated_at = NOW()
        WHERE bot_id = $1
          AND worker_id = $3
          AND lease_generation = $6
          AND status IN ('starting', 'running', 'retrying')
          AND last_heartbeat_at >= NOW() - ($7::int * INTERVAL '1 second')
        RETURNING bot_id
      `, [
        state.id,
        state.status,
        String(workerId),
        state.lastErrorCode || null,
        state.lastErrorMessage || null,
        String(leaseGeneration),
        leaseSeconds
      ]);
      if (result.rowCount !== 1) {
        const error = new Error('Customer bot runtime lease ownership was lost');
        error.code = 'BOT_RUNTIME_LEASE_LOST';
        throw error;
      }
    } catch (error) {
      if (String(state.leaseGeneration ?? '') !== String(leaseGeneration ?? '')) return;
      if (!warnedStatusTable) {
        warnedStatusTable = true;
        logger.error('BOT RUNTIME STATUS PERSISTENCE UNAVAILABLE:', safeErrorSummary(error, 'Bot runtime status persistence failed'));
      }
      if (!state.stopRequested) {
        state.stopRequested = true;
        state.terminationStatus = 'stopped';
        state.terminationError = error;
        if (state.wakeRetry) state.wakeRetry();
        if (state.bot && typeof state.bot.stop === 'function') {
          Promise.resolve(state.bot.stop()).catch(stopError => {
            logger.error('CUSTOMER BOT LEASE-LOSS STOP ERROR ' + state.id + ':', safeErrorSummary(stopError, 'Customer bot stop failed'));
          });
        }
      }
      if (!statusPersistenceFailureNotified && typeof onStatusPersistError === 'function') {
        statusPersistenceFailureNotified = true;
        try {
          const safeCallbackError = new Error(safeErrorSummary(error, 'Bot runtime status persistence failed'));
          if (typeof error.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code)) safeCallbackError.code = error.code;
          onStatusPersistError(safeCallbackError);
        } catch (callbackError) {
          logger.error('BOT RUNTIME STATUS FAILURE HANDLER ERROR:', safeErrorSummary(callbackError, 'Bot runtime status callback failed'));
        }
      }
    }
  }

  function setStatus(state, status, error) {
    state.status = status;
    if (error) {
      state.lastErrorCode = String(error.error_code || error.code || '');
      state.lastErrorMessage = safeErrorSummary(error, 'Customer bot runtime failed');
    } else if (status === 'running' || status === 'starting' || status === 'stopped') {
      state.lastErrorCode = null;
      state.lastErrorMessage = null;
    }
    void persistStatus(state);
  }

  function waitForRetry(ms, state) {
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(state.retryTimer);
        state.retryTimer = null;
        state.wakeRetry = null;
        resolve();
      };
      state.retryTimer = setTimeout(finish, ms);
      state.wakeRetry = finish;
    });
  }

  async function checkRunningBotAuthorization(botId) {
    const result = await pool.query(`
      SELECT 1
      FROM telegram_bots b
      WHERE b.id = $1
        AND b.active = TRUE
        AND b.update_transport = 'polling'
        AND b.token_ciphertext IS NOT NULL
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
      LIMIT 1
    `, [botId]);
    return result.rowCount === 1;
  }

  async function revokeRunningBot(state, error) {
    if (state.stopRequested) return;
    state.stopRequested = true;
    state.terminationStatus = 'unauthorized';
    state.terminationError = error;
    setStatus(state, 'unauthorized', error);
    if (state.wakeRetry) state.wakeRetry();
    if (state.bot) {
      try { await state.bot.stop(); }
      catch (stopError) {
        logger.error('CUSTOMER BOT AUTHORIZATION STOP ERROR ' + state.id + ':', safeErrorSummary(stopError, 'Customer bot stop failed'));
      }
    }
  }

  async function assertRuntimeLease(state) {
    if (state.leaseGeneration === null || state.leaseGeneration === undefined) {
      const error = new Error('Customer bot runtime has no fencing lease; refusing to continue');
      error.code = 'BOT_RUNTIME_LEASE_LOST';
      throw error;
    }
    let ownership;
    try {
      ownership = await pool.query(`
        SELECT bot_id FROM bot_runtime_status
        WHERE bot_id = $1 AND worker_id = $2 AND lease_generation = $3
          AND last_heartbeat_at >= NOW() - ($4::int * INTERVAL '1 second')
        LIMIT 1
      `, [state.id, String(workerId), String(state.leaseGeneration), state.leaseSeconds || 90]);
    } catch (cause) {
      const error = new Error('Could not verify customer bot runtime lease; refusing to continue');
      error.code = 'BOT_RUNTIME_LEASE_LOST';
      error.cause = cause;
      throw error;
    }
    if (ownership.rowCount !== 1) {
      const error = new Error('Customer bot runtime fencing lease expired or transferred');
      error.code = 'BOT_RUNTIME_LEASE_LOST';
      throw error;
    }
  }

  async function runCustomerBot(record, state) {
    let token;
    try {
      token = decryptToken(record);
    } catch (error) {
      setStatus(state, 'error', error);
      return;
    }

    state.heartbeatTimer = setInterval(() => { void persistStatus(state); }, heartbeatIntervalMs);
    if (typeof state.heartbeatTimer.unref === 'function') state.heartbeatTimer.unref();
    state.authorizationTimer = setInterval(() => {
      if (state.authorizationCheckBusy || state.stopRequested) return;
      state.authorizationCheckBusy = true;
      state.authorizationCheckPromise = (async () => {
        try {
          const authorized = await checkRunningBotAuthorization(state.id);
          if (!authorized) {
            const error = new Error('Customer bot project release authorization is no longer valid');
            error.code = 'PROJECT_RELEASE_REVOKED';
            await revokeRunningBot(state, error);
          }
        } catch (error) {
          error.code = error.code || 'AUTHORIZATION_CHECK_FAILED';
          await revokeRunningBot(state, error);
        } finally {
          state.authorizationCheckBusy = false;
        }
      })();
    }, authorizationCheckIntervalMs);
    if (typeof state.authorizationTimer.unref === 'function') state.authorizationTimer.unref();

    try {
      while (!runtimeStopping && !state.stopRequested) {
        const startedAt = Date.now();
        try {
          await assertRuntimeLease(state);
          state.bot = createCustomerBot(record, token, { productEngineTelegramRuntime });
          await assertRuntimeLease(state);
          setStatus(state, 'starting');
          await state.bot.start({
            onStart: info => {
              setStatus(state, 'running');
              logger.log('Customer bot ' + state.id + ' running: @' + (info.username || record.username || 'unknown'));
            }
          });
          if (runtimeStopping || state.stopRequested) break;
          throw new Error('Polling loop ended unexpectedly');
        } catch (error) {
          if (error.code === 'BOT_RUNTIME_LEASE_LOST') {
            state.stopRequested = true;
            state.terminationStatus = 'stopped';
            state.terminationError = error;
            if (state.wakeRetry) state.wakeRetry();
            if (state.bot && typeof state.bot.stop === 'function') {
              try { await state.bot.stop(); }
              catch (stopError) { logger.error('CUSTOMER BOT FENCED STOP ERROR ' + state.id + ':', safeErrorSummary(stopError, 'Customer bot stop failed')); }
            }
            state.bot = null;
            break;
          }
          state.bot = null;
          if (runtimeStopping || state.stopRequested) break;
          const errorCode = Number(error.error_code || 0);
          if (errorCode === 409 || errorCode === 401) {
            setStatus(state, errorCode === 409 ? 'conflict' : 'unauthorized', error);
            logger.error('CUSTOMER BOT ' + state.id + ' STOPPED:', errorCode, safeErrorSummary(error, 'Customer bot stopped'));
            break;
          }
          if (Date.now() - startedAt >= 300000) state.retryCount = 0;
          state.retryCount += 1;
          const retryAfter = Number(error.parameters?.retry_after || 0);
          const delay = retryAfter > 0
            ? retryAfter * 1000 + 1000
            : Math.min(60000, 2000 * Math.pow(2, Math.min(state.retryCount - 1, 5))) + Math.floor(Math.random() * 1000);
          setStatus(state, 'retrying', error);
          logger.error('CUSTOMER BOT ' + state.id + ' RETRY ' + state.retryCount + ' IN ' + Math.ceil(delay / 1000) + 's:', errorCode, safeErrorSummary(error, 'Customer bot polling failed'));
          await waitForRetry(delay, state);
        }
      }
    } finally {
      clearInterval(state.heartbeatTimer);
      clearInterval(state.authorizationTimer);
      state.heartbeatTimer = null;
      state.authorizationTimer = null;
      await state.authorizationCheckPromise;
      state.bot = null;
      if (state.terminationStatus) setStatus(state, state.terminationStatus, state.terminationError);
      else if (state.stopRequested || runtimeStopping) setStatus(state, 'stopped');
      else if (!['conflict', 'unauthorized', 'error'].includes(state.status)) setStatus(state, 'stopped');
      logger.log('CUSTOMER BOT ' + state.id + ' runtime ended: ' + state.status);
    }
  }

  function activeTaskCount() {
    return Array.from(runningBots.values()).filter(state => Boolean(state.task)).length;
  }

  function startRecord(record) {
    const id = String(record.id);
    if (!/^\d+$/.test(String(record.project_id || '')) ||
        !/^\d+$/.test(String(record.client_id || ''))) {
      throw new Error('Customer bot must have a trusted project and client ownership binding');
    }
    if (!/^\d+$/.test(String(record.leaseGeneration ?? ''))) {
      const error = new Error('Customer bot startup requires a valid, pre-acquired fencing lease; use startClaimedBot');
      error.code = 'BOT_RUNTIME_LEASE_REQUIRED';
      throw error;
    }
    let state = runningBots.get(id);
    if (state && state.task) return state;
    if (activeTaskCount() >= maxBots) throw new Error('Maximum active customer bots reached (' + maxBots + ')');

    if (!state) {
      state = {
        id,
        leaseGeneration: record.leaseGeneration ?? null,
        leaseSeconds: record.leaseSeconds ?? 90,
        bot: null,
        task: null,
        status: 'stopped',
        retryCount: 0,
        stopRequested: false,
        retryTimer: null,
        wakeRetry: null,
        heartbeatTimer: null,
        authorizationTimer: null,
        authorizationCheckBusy: false,
        authorizationCheckPromise: Promise.resolve(),
        terminationStatus: null,
        terminationError: null,
        lastErrorCode: null,
        lastErrorMessage: null
      };
      runningBots.set(id, state);
    }

    state.leaseGeneration = record.leaseGeneration ?? null;
    state.leaseSeconds = record.leaseSeconds ?? 90;
    state.stopRequested = false;
    state.terminationStatus = null;
    state.terminationError = null;
    runtimeStopping = false;
    state.task = runCustomerBot(record, state)
      .catch(error => {
        setStatus(state, 'error', error);
        logger.error('CUSTOMER BOT ' + id + ' RUNTIME FAILURE:', safeErrorSummary(error, 'Customer bot runtime failed'));
      })
      .finally(() => {
        state.task = null;
      });
    return state;
  }

  async function startBotById(botId, leaseSeconds = 90) {
    const id = String(botId);
    if (!/^\d+$/.test(id)) throw new TypeError('A valid bot id is required');
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 30) throw new RangeError('leaseSeconds must be at least 30 seconds');
    const existing = runningBots.get(id);
    if (existing?.task) return existing;
    if (activeTaskCount() >= maxBots) throw new Error('Maximum active customer bots reached (' + maxBots + ')');
    if (productEngineWorkerSupervisor) await productEngineWorkerSupervisor.start();
    const claim = await claimNextBot(pool, workerId, leaseSeconds, id);
    if (!claim) {
      const error = new Error('Bot is already owned by a live worker, inactive, or not approved for polling');
      error.code = 'BOT_RUNTIME_LEASE_UNAVAILABLE';
      throw error;
    }
    return startClaimedBot(claim.botId, claim.leaseGeneration, leaseSeconds);
  }

  async function startClaimedBotUnlocked(botId, leaseGeneration, leaseSeconds = 90) {
    const id = String(botId);
    if (!/^\d+$/.test(id)) throw new TypeError('A valid bot id is required');
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 30) throw new RangeError('leaseSeconds must be at least 30 seconds');
    if (!/^\d+$/.test(String(leaseGeneration ?? ''))) {
      throw new TypeError('A valid fencing lease generation is required');
    }
    const ownership = await pool.query(`
      SELECT bot_id
      FROM bot_runtime_status
      WHERE bot_id = $1
        AND worker_id = $2
        AND lease_generation = $3
        AND status IN ('starting', 'running', 'retrying')
        AND last_heartbeat_at >= NOW() - ($4::int * INTERVAL '1 second')
      LIMIT 1
    `, [id, String(workerId), String(leaseGeneration), leaseSeconds]);
    if (ownership.rowCount !== 1) {
      const error = new Error('Bot runtime lease is expired or no longer owned; refusing startup');
      error.code = 'BOT_RUNTIME_LEASE_LOST';
      throw error;
    }
    const currentState = runningBots.get(id);
    if (currentState && String(currentState.leaseGeneration) !== String(leaseGeneration)) {
      if (currentState.task) await stopBotByIdUnlocked(id);
      if (runningBots.get(id) === currentState) runningBots.delete(id);
    }
    const result = await pool.query(`
      SELECT id, project_id, client_id, name, username, token_ciphertext, token_iv, token_auth_tag
      FROM telegram_bots
      WHERE id = $1 AND active = TRUE AND update_transport = 'polling' AND token_ciphertext IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM client_projects p
          JOIN project_specs s ON s.project_id = p.id AND s.status = 'approved'
          JOIN project_release_candidates r ON r.project_id = p.id AND r.spec_version = s.version AND r.status = 'approved'
          JOIN project_deployment_authorizations a ON a.release_id = r.id AND a.status = 'authorized'
          WHERE p.id = telegram_bots.project_id AND p.client_id = telegram_bots.client_id
            AND p.status = 'spec_approved'
            AND s.version = (SELECT MAX(latest.version) FROM project_specs latest WHERE latest.project_id = p.id AND latest.status = 'approved')
        )
      LIMIT 1
    `, [id]);
    if (!result.rowCount) throw new Error('Bot not found, inactive, missing encrypted token, or not configured for polling or approved project release');
    const finalOwnership = await pool.query(`
      SELECT bot_id FROM bot_runtime_status
      WHERE bot_id = $1 AND worker_id = $2 AND lease_generation = $3
        AND status IN ('starting', 'running', 'retrying')
        AND last_heartbeat_at >= NOW() - ($4::int * INTERVAL '1 second')
      LIMIT 1
    `, [id, String(workerId), String(leaseGeneration), leaseSeconds]);
    if (finalOwnership.rowCount !== 1) {
      const error = new Error('Bot runtime lease changed during startup; refusing stale generation installation');
      error.code = 'BOT_RUNTIME_LEASE_LOST';
      throw error;
    }
    return startRecord({ ...result.rows[0], leaseGeneration: String(leaseGeneration), leaseSeconds });
  }

  async function startClaimedBot(botId, leaseGeneration, leaseSeconds = 90) {
    if (productEngineWorkerSupervisor) await productEngineWorkerSupervisor.start();
    const id = String(botId);
    return withBotOperationLock(id, () => startClaimedBotUnlocked(id, leaseGeneration, leaseSeconds));
  }

  async function stopBotByLease(botId, leaseGeneration) {
    const id = String(botId);
    return withBotOperationLock(id, async () => {
      const state = runningBots.get(id);
      if (!state) return { id, status: 'stopped', wasRunning: false };
      if (leaseGeneration === null || leaseGeneration === undefined ||
          String(state.leaseGeneration) !== String(leaseGeneration)) {
        return { id, status: state.status, wasRunning: false, skipped: true, reason: 'lease_mismatch' };
      }
      return stopBotByIdUnlocked(id);
    });
  }

  async function stopBotById(botId) {
    const id = String(botId);
    return withBotOperationLock(id, () => stopBotByIdUnlocked(id));
  }

  async function stopBotByIdUnlocked(botId) {
    const id = String(botId);
    const state = runningBots.get(id);
    if (!state) return { id, status: 'stopped', wasRunning: false };
    state.stopRequested = true;
    if (state.wakeRetry) state.wakeRetry();
    if (state.bot) {
      try { await state.bot.stop(); }
      catch (error) { logger.error('CUSTOMER BOT STOP ERROR ' + id + ':', safeErrorSummary(error, 'Customer bot stop failed')); }
    }
    if (state.task) await state.task;
    setStatus(state, 'stopped');
    return { id, status: state.status, wasRunning: true };
  }

  async function startBotRuntime(leaseSeconds = 90) {
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 30) throw new RangeError('leaseSeconds must be at least 30 seconds');
    runtimeStopping = false;
    const result = await pool.query(`
      SELECT id
      FROM telegram_bots
      WHERE active = TRUE AND update_transport = 'polling' AND token_ciphertext IS NOT NULL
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
        WHERE p.id = telegram_bots.project_id
          AND p.client_id = telegram_bots.client_id
          AND p.status = 'spec_approved'
          AND s.version = (
            SELECT MAX(latest.version)
            FROM project_specs latest
            WHERE latest.project_id = p.id AND latest.status = 'approved'
          )
      )
      ORDER BY id ASC
    `);
    const records = result.rows;
    if (productEngineWorkerSupervisor) await productEngineWorkerSupervisor.start();
    logger.log('Customer bots found: ' + records.length);
    let started = 0;
    for (const record of records.slice(0, maxBots)) {
      try {
        const claim = await claimNextBot(pool, workerId, leaseSeconds, String(record.id));
        if (!claim) continue;
        await startClaimedBot(claim.botId, claim.leaseGeneration, leaseSeconds);
        started += 1;
      } catch (error) {
        logger.error('CUSTOMER BOT CLAIM/START FAILED ' + record.id + ':', safeErrorSummary(error, 'Customer bot claim or start failed'));
      }
    }
    if (records.length > maxBots) {
      logger.error('CUSTOMER BOT CAPACITY LIMIT: ' + records.length + ' active records found; only first ' + maxBots + ' were considered.');
    }
    return { found: records.length, started, capacity: maxBots };
  }

  async function stopBotRuntime() {
    runtimeStopping = true;
    if (productEngineWorkerSupervisor) await productEngineWorkerSupervisor.stop();
    const states = Array.from(runningBots.values());
    await Promise.allSettled(states.map(state => stopBotById(state.id)));
    runningBots.clear();
  }

  function getRunningBotCount() {
    return Array.from(runningBots.values()).filter(state => state.status === 'running').length;
  }

  function getBotRuntimeStatus(botId) {
    const state = runningBots.get(String(botId));
    return state ? state.status : 'not_loaded';
  }

  function getRuntimeSnapshot() {
    return Array.from(runningBots.values()).map(state => ({
      id: state.id,
      status: state.status,
      retryCount: state.retryCount,
      lastErrorCode: state.lastErrorCode,
      lastErrorMessage: state.lastErrorMessage,
      running: state.status === 'running'
    }));
  }

  return {
    startBotRuntime,
    stopBotRuntime,
    startBotById,
    startClaimedBot,
    stopBotByLease,
    stopBotById,
    getRunningBotCount,
    getBotRuntimeStatus,
    getRuntimeSnapshot
  };
}

let defaultRuntime = null;

function getDefaultRuntime() {
  if (!defaultRuntime) {
    const { pool, decryptToken } = require('./db');
    const { createCustomerBot } = require('./customer-bot');
    const { createProductEngineTelegramRuntime } = require('./product-engine-telegram-runtime');
    const productEngineTelegramRuntime = createProductEngineTelegramRuntime({
      pool,
      adminId: process.env.TELEGRAM_ADMIN_ID,
      decryptBotToken: decryptToken
    });
    defaultRuntime = createBotRuntime({
      pool, decryptToken, createCustomerBot, productEngineTelegramRuntime
    });
  }
  return defaultRuntime;
}

module.exports = {
  createBotRuntime,
  startBotRuntime: (...args) => getDefaultRuntime().startBotRuntime(...args),
  stopBotRuntime: (...args) => getDefaultRuntime().stopBotRuntime(...args),
  startBotById: (...args) => getDefaultRuntime().startBotById(...args),
  stopBotByLease: (...args) => getDefaultRuntime().stopBotByLease(...args),
  stopBotById: (...args) => getDefaultRuntime().stopBotById(...args),
  getRunningBotCount: (...args) => getDefaultRuntime().getRunningBotCount(...args),
  getBotRuntimeStatus: (...args) => getDefaultRuntime().getBotRuntimeStatus(...args),
  getRuntimeSnapshot: (...args) => getDefaultRuntime().getRuntimeSnapshot(...args)
};
