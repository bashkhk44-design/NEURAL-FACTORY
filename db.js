const { Pool } = require('pg');
const crypto = require('crypto');
const { getPostgresSslConfig } = require('./postgres-ssl');

const databaseConfig = require('./database-config');
const databaseUrl = databaseConfig.getDatabaseUrl(process.env);

const pool = new Pool({
  connectionString: databaseUrl,
  ssl: getPostgresSslConfig(),
  max: 3,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

const lockPool = new Pool({
  connectionString: databaseConfig.getDirectDatabaseUrl(process.env),
  ssl: getPostgresSslConfig(),
  max: 1,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

pool.on('error', (err) => {
  console.error('POSTGRES IDLE CLIENT ERROR:', err.message);
});

lockPool.on('error', (err) => {
  console.error('POSTGRES LOCK POOL ERROR:', err.message);
});

function getEncryptionKey() {
  const value = process.env.BOTS_ENCRYPTION_KEY || '';

  if (!/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error('BOTS_ENCRYPTION_KEY غير مضبوط بشكل صحيح في Render');
  }

  return Buffer.from(value, 'hex');
}

function encryptToken(token) {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let encrypted = cipher.update(token, 'utf8', 'base64');
  encrypted += cipher.final('base64');

  return {
    ciphertext: encrypted,
    iv: iv.toString('hex'),
    authTag: cipher.getAuthTag().toString('hex'),
    fingerprint: crypto
      .createHmac('sha256', key)
      .update(token)
      .digest('hex')
  };
}

function decryptToken(record) {
  const key = getEncryptionKey();

  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(record.token_iv, 'hex')
  );

  decipher.setAuthTag(Buffer.from(record.token_auth_tag, 'hex'));

  let decrypted = decipher.update(
    record.token_ciphertext,
    'base64',
    'utf8'
  );

  decrypted += decipher.final('utf8');
  return decrypted;
}


function encryptSecret(value) {
  if (typeof value !== 'string' || !value.length) {
    throw new Error('قيمة السر يجب أن تكون نصاً غير فارغ.');
  }

  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

  const ciphertext = Buffer.concat([
    cipher.update(value, 'utf8'),
    cipher.final()
  ]).toString('base64');

  return {
    ciphertext,
    iv: iv.toString('hex'),
    authTag: cipher.getAuthTag().toString('hex')
  };
}

function decryptSecret(record) {
  if (
    !record ||
    !record.secret_ciphertext ||
    !record.secret_iv ||
    !record.secret_auth_tag
  ) {
    throw new Error('بيانات السر المشفر غير مكتملة.');
  }

  const key = getEncryptionKey();
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(record.secret_iv, 'hex')
  );

  decipher.setAuthTag(Buffer.from(record.secret_auth_tag, 'hex'));

  const decrypted = Buffer.concat([
    decipher.update(record.secret_ciphertext, 'base64'),
    decipher.final()
  ]);

  return decrypted.toString('utf8');
}

async function initDatabase() {
  // Schema ownership belongs to the reviewed migration runner, never app startup.
  return verifyDatabaseSchema();
}

async function verifyDatabaseSchema() {
  const requiredTables = [
    'telegram_bots',
    'clients',
    'client_projects',
    'client_conversations',
    'project_specs',
    'project_events',
    'client_intake_sessions',
    'project_secrets',
    'project_ai_jobs',
    'project_ai_job_attempts',
    'project_build_approvals',
    'project_release_candidates',
    'project_release_approvals',
    'project_deployment_authorizations',
    'project_staff',
    'bot_runtime_status',
    'bot_inbound_updates',
    'platform_jobs',
    'ai_usage',
    'platform_audit_logs',
    'schema_migrations',
    'bot_runtime_commands',
    'bot_worker_status',
    'bot_auto_remediation_attempts',
    'platform_bot_inbound_updates',
    'product_engine_records',
    'product_engine_conversation_sessions',
    'product_engine_update_receipts',
    'product_engine_conversation_outbox',
    'product_engine_result_notifications',
    'product_catalog',
    'capability_definitions',
    'capability_dependencies',
    'product_capabilities',
    'project_capability_profiles',
    'project_capability_items',
    'store_products',
    'store_checkout_quotes',
    'store_stock_reservations',
    'store_customer_carts',
    'restaurant_menu_items',
    'restaurant_order_quotes',
    'booking_services',
    'booking_slots',
    'booking_reservations',
    'service_catalog',
    'service_work_items',
    'media_sources',
    'media_assets',
    'topup_offers',
    'topup_quotes',
    'topup_work_items',
    'manual_payment_intents'
  ];

  const result = await pool.query(
    `SELECT table_name,
            to_regclass('public.' || table_name) IS NOT NULL AS exists
     FROM unnest($1::text[]) AS required(table_name)`,
    [requiredTables]
  );

  const missing = result.rows
    .filter((row) => !row.exists)
    .map((row) => row.table_name);

  if (missing.length) {
    throw new Error(
      'Database schema is not migrated. Apply the reviewed migrations with the owner role. Missing tables: ' +
      missing.join(', ')
    );
  }

  return true;
}

async function insertTelegramBot({ name, username, token, projectId }) {
  if (!/^\d+$/.test(String(projectId || ''))) {
    throw new TypeError('A valid approved project id is required to register a customer bot');
  }
  const encrypted = encryptToken(token);

  const result = await pool.query(
    `INSERT INTO telegram_bots
      (name, username, active, token_ciphertext,
       token_iv, token_auth_tag, token_fingerprint, client_id, project_id)
     SELECT $1, $2, TRUE, $3, $4, $5, $6, p.client_id, p.id
     FROM client_projects p
     WHERE p.id = $7
       AND p.status = 'spec_approved'
       AND EXISTS (
         SELECT 1 FROM project_specs s
         WHERE s.project_id = p.id AND s.status = 'approved'
       )
       AND EXISTS (
         SELECT 1
         FROM project_specs s
         JOIN project_release_candidates r
           ON r.project_id = s.project_id
          AND r.spec_version = s.version
          AND r.status = 'approved'
         JOIN project_deployment_authorizations a
           ON a.release_id = r.id AND a.status = 'authorized'
         WHERE s.project_id = p.id
           AND s.status = 'approved'
           AND s.version = (
             SELECT MAX(latest.version)
             FROM project_specs latest
             WHERE latest.project_id = p.id AND latest.status = 'approved'
           )
       )
     RETURNING id, name, username, active, client_id, project_id, created_at`,
    [
      name,
      username,
      encrypted.ciphertext,
      encrypted.iv,
      encrypted.authTag,
      encrypted.fingerprint,
      String(projectId)
    ]
  );

  if (!result.rowCount) {
    throw new Error('Project is not eligible for bot registration: ownership, approved spec, approved release and deployment authorization are required');
  }
  return result.rows[0];
}


async function assignTelegramBotToProject({ botId, projectId }) {
  if (!/^\d+$/.test(String(botId || '')) || !/^\d+$/.test(String(projectId || ''))) {
    throw new TypeError('Valid bot and approved project ids are required');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const bot = await client.query(`
      SELECT id, client_id, project_id, active, update_transport
      FROM telegram_bots
      WHERE id = $1
      FOR UPDATE
    `, [String(botId)]);
    if (!bot.rowCount) throw new Error('Bot not found');

    if (bot.rows[0].project_id !== null) {
      if (String(bot.rows[0].project_id) === String(projectId)) {
        const existingProject = await client.query(
          'SELECT client_id FROM client_projects WHERE id = $1 FOR UPDATE',
          [String(projectId)]
        );
        if (!existingProject.rowCount ||
            bot.rows[0].client_id === null ||
            String(bot.rows[0].client_id) !== String(existingProject.rows[0].client_id)) {
          throw new Error('Bot and project ownership mismatch; manual data repair is required');
        }
        await client.query('COMMIT');
        return bot.rows[0];
      }
      throw new Error('Bot is already assigned to another project; reassignment requires a separate audited transfer');
    }
    if (bot.rows[0].client_id !== null) {
      throw new Error('Bot has a partial ownership assignment and requires manual data repair');
    }

    const project = await client.query(`
      SELECT p.id, p.client_id
      FROM client_projects p
      WHERE p.id = $1
        AND p.status = 'spec_approved'
        AND EXISTS (
          SELECT 1 FROM project_specs s
          WHERE s.project_id = p.id
            AND s.status = 'approved'
            AND s.version = (
              SELECT MAX(latest.version)
              FROM project_specs latest
              WHERE latest.project_id = p.id AND latest.status = 'approved'
            )
        )
        AND EXISTS (
          SELECT 1
          FROM project_specs s
          JOIN project_release_candidates r
            ON r.project_id = p.id
           AND r.spec_version = s.version
           AND r.status = 'approved'
          JOIN project_deployment_authorizations a
            ON a.release_id = r.id AND a.status = 'authorized'
          WHERE s.project_id = p.id
            AND s.status = 'approved'
            AND s.version = (
              SELECT MAX(latest.version)
              FROM project_specs latest
              WHERE latest.project_id = p.id AND latest.status = 'approved'
            )
        )
      LIMIT 1
      FOR UPDATE
    `, [String(projectId)]);
    if (!project.rowCount) {
      throw new Error('Project is not eligible: latest approved specification, release and deployment authorization are required');
    }

    const updated = await client.query(`
      UPDATE telegram_bots
      SET client_id = $2, project_id = $3
      WHERE id = $1 AND client_id IS NULL AND project_id IS NULL
      RETURNING id, name, username, client_id, project_id, active, update_transport
    `, [String(botId), project.rows[0].client_id, project.rows[0].id]);
    if (!updated.rowCount) throw new Error('Bot ownership changed during assignment');

    await client.query('COMMIT');
    return updated.rows[0];
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    client.release();
  }
}


async function getActiveTelegramBots() {
  const result = await pool.query(`
    SELECT id, name, username, token_ciphertext,
           token_iv, token_auth_tag
    FROM telegram_bots
    WHERE active = TRUE
      AND token_ciphertext IS NOT NULL
    ORDER BY id ASC
  `);

  return result.rows.map(record => ({
    ...record,
    token: decryptToken(record)
  }));
}


let runtimeLockClient = null;
let runtimeLockFailureHandler = null;
let runtimeLockFailureClient = null;
let runtimeLockFailureError = null;
let lockPoolEndPromise = null;

function setRuntimeLockFailureHandler(handler) {
  if (handler !== null && typeof handler !== 'function') {
    throw new TypeError('Runtime lock failure handler must be a function or null');
  }
  runtimeLockFailureHandler = handler;
}

function notifyRuntimeLockFailure(client, err) {
  if (runtimeLockClient !== client || runtimeLockFailureClient === client) return;

  runtimeLockFailureClient = client;
  runtimeLockClient = null;
  const error = err instanceof Error
    ? err
    : new Error(String(err || 'Telegram runtime lock connection lost'));
  runtimeLockFailureError = error;

  console.error('TELEGRAM RUNTIME LOCK FAILURE:', error.message);

  try {
    client.release(error);
  } catch (_) {}

  if (runtimeLockFailureHandler) {
    Promise.resolve()
      .then(() => runtimeLockFailureHandler(error))
      .catch(handlerError => {
        console.error('RUNTIME LOCK FAILURE HANDLER ERROR:', handlerError.message);
      });
  }
}

function closeLockPool() {
  if (!lockPoolEndPromise) {
    lockPoolEndPromise = lockPool.end();
  }
  return lockPoolEndPromise;
}

async function acquireTelegramRuntimeLock() {
  if (runtimeLockClient) {
    const stillHeld = await isTelegramRuntimeLockHeld();
    if (stillHeld) return true;

    const staleClient = runtimeLockClient;
    if (staleClient) {
      runtimeLockClient = null;
      try {
        staleClient.release();
      } catch (_) {}
    }
  }

  const client = await lockPool.connect();

  try {
    const result = await client.query(
      'SELECT pg_try_advisory_lock($1, $2) AS locked',
      [20261115, 1]
    );

    if (!result.rows[0].locked) {
      client.release();
      return false;
    }

    runtimeLockClient = client;
    runtimeLockFailureClient = null;
    runtimeLockFailureError = null;

    client.on('error', (err) => {
      notifyRuntimeLockFailure(client, err);
    });

    client.on('end', () => {
      notifyRuntimeLockFailure(
        client,
        new Error('Telegram runtime lock connection ended')
      );
    });

    console.log('Telegram runtime lock acquired using direct connection');
    return true;
  } catch (err) {
    client.release(err);
    throw err;
  }
}

async function isTelegramRuntimeLockHeld() {
  const client = runtimeLockClient;

  if (!client || runtimeLockFailureClient === client) {
    return false;
  }

  try {
    const result = await client.query(
      `SELECT EXISTS (
        SELECT 1
        FROM pg_locks
        WHERE locktype = 'advisory'
          AND pid = pg_backend_pid()
          AND classid = 20261115::oid
          AND objid = 1::oid
          AND objsubid = 2
      ) AS locked`
    );

    return runtimeLockClient === client
      && runtimeLockFailureClient !== client
      && result.rows[0]?.locked === true;
  } catch (err) {
    notifyRuntimeLockFailure(client, err);
    return false;
  }
}

async function releaseTelegramRuntimeLock() {
  const client = runtimeLockClient;
  runtimeLockClient = null;

  let releaseError = runtimeLockFailureError;

  try {
    if (client && !releaseError) {
      await client.query(
        'SELECT pg_advisory_unlock($1, $2)',
        [20261115, 1]
      );
      console.log('Telegram runtime lock released');
    }
  } catch (err) {
    releaseError = err;
    console.error('RUNTIME LOCK UNLOCK ERROR:', err.message);
  } finally {
    if (client) {
      try {
        client.release(releaseError || undefined);
      } catch (err) {
        console.error('RUNTIME LOCK CLIENT RELEASE ERROR:', err.message);
      }
    }

    await closeLockPool();
  }
}

module.exports = {
  pool,
  initDatabase,
  verifyDatabaseSchema,
  insertTelegramBot,
  assignTelegramBotToProject,
  getActiveTelegramBots,
  decryptToken,
  encryptSecret,
  decryptSecret,
  acquireTelegramRuntimeLock,
  isTelegramRuntimeLockHeld,
  releaseTelegramRuntimeLock,
  setRuntimeLockFailureHandler
};
