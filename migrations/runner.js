'use strict';

require('dotenv').config();

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  getPostgresSslConfig,
  stripPostgresSslConnectionStringOptions
} = require('../postgres-ssl');

const LOCK_KEY_1 = 20261117;
const LOCK_KEY_2 = 1;

// Reviewed migration inventory for NEURAL-FACTORY. Any SQL change requires
// explicit review and a matching SHA-256 update in this manifest.
const APPROVED_MIGRATION_CHECKSUMS = Object.freeze({
  '000_neural_factory_core_schema.sql': 'aca0cbf76c92ef96e957c7f58d1e93910fc69cc83d5c22bf52ef7991c71cdbf4',
  '001_foundation_database.sql': '5a47542cfbb66e814308072f842a182f837d9b1a9747060b6517788764c8724f',
  '002_distributed_bot_worker_indexes.sql': 'b2d6ca25efa36c9dc74cf78028548fec7ea2f6e1d8f49412c52d244dee46e87e',
  '003_bot_runtime_commands.sql': '4ff5d6a92662018fdb2d0fad1b047df3ccc86095ab5ca8f32aa4783a41224e01',
  '004_manager_command_recovery.sql': '9b6b11d4a624a8d1ce46bf65fd6b0b76cf3d2eef7bdb91f9bc7f114e1caf29d1',
  '005_worker_health_heartbeats.sql': 'ccdbcd7ebc8aaeb66ce924d06fa2d00ac89232025292a675872a80c180c2a947',
  '006_auto_remediation_audit.sql': 'e586d2edff10d8dc398775b56ae6475cd2aa1d7e5ceea21736f8570b621a9927',
  '007_platform_bot_inbox.sql': 'c3cb9414370e9e3b467b763bc43d2c3d90d026552082fe7553af8acbdffe3277',
  '20261118_bot_runtime_status.sql': 'cea92604a46b20c84d5a0c9e2dda1a008f5433f9adff394239db0ef176ae2009',
  '20261119_bot_inbound_update_lease_owner.sql': '70e69f5bc3f2bd2eb59356631dbb67a77246961aeaead587b21359dd5a8a17cf',
  '20261119_bot_update_transport.sql': '1c57cfc0efa0375708a5b62fcfa86d4be7bb2604436f00d0ce3bb8b084e688da',
  '20261120_telegram_conversation_idempotency.sql': 'f4d18b8d428de7040c99b3bde115ff03116320f5853529cee426478f2a89f9ef',
  '20261123_bot_runtime_lease_fencing.sql': '2384139fdd964c657ef9ce7257d6924bba5d3f19de4fd45cc0a97a429192d244',
  '20261123_product_engine_records.sql': '55e0f336be78c72bedb854f60f7b3696e691c2135d24d7358f9959fdab37101c',
  '20261123_product_engine_conversation_sessions.sql': 'a419ccf7ee76aebc0af90802caa5223dd10a126a745497a0be80d65d22dba26a',
  '20261123_product_engine_conversation_outbox_fencing.sql': '0b60d642c1b7c237b4b3f2fbbcfd990acf349eaf80373c5284b1b4687b4bb2af',
  '20261123_product_engine_result_notifications.sql': 'df9a86d897bd5c1f665651bc644d1412e049d9590a80f220a22783cc56872c10',
  '20261123_product_games_engine.sql': '411835d68dad26a4c9cec73a36a2b0e0e7325534de7b0978c2c1ceccb3f0e0d4',
  '20261124_product_capability_registry.sql': '71cc65a0bf96f61b841239808b9d1a5b8367ab21393f6886222b4cfb562b4e97',
  '20261125_deprecate_games_product.sql': '7fb09b78417a3efd683afd62aa25f50b97b3c01a4efe2d7d8dd6bcbf1d7750d4',
  '20261126_immutable_registry_definitions.sql': '4c144c8ccfd683d24e44e0b232c46e7835279ec9bb76a3ea6da22ffc6a0bfb5a',
  '20261124_project_ai_job_retry_cycles.sql': '7217da8c067b44c8cc5aa0c85d8fa2a347918738fbc2775c45da32a671a228bc',
  '20261125_project_ai_job_updated_at.sql': '43df535e27da19968c006f923d440d2ebc0938cb989915e6811e9397a45f180f',
  '20261125_platform_ingress_role_grants.sql': 'e69c694bdcca01e78aef3f94a411144b3824e7a9ec6543afcd0da66bc1f3b2c8',
  '20261124_store_catalog_inventory.sql': 'a23a831d224a18a1f3580e579ff5e0aa5e663e7c64ab1efd15047dc882e8313a',
  '20261124_store_customer_carts.sql': '140fb384a1d62fea34322a9a30554a4095584ea11ead1a6316cca4fd7013d669',
  '20261124_restaurant_native_menu.sql': '2f147ced2110986537cdd75140918c34fb3ae2f3be1cedd861ec256f0f3e6744',
  '20261124_booking_native_slots.sql': 'acc62248fcd7b275efdd70bedd233e562daa7cf9a766a5844552052b9922f6ed',
  '20261124_service_native_catalog.sql': '649cb1ddc34352649023e092c4ed970a58bccacfac9495c9c4b0ded9a2fb67d1',
  '20261124_project_staff_registry.sql': '4705b2df459f372fea4ca48b85f9c0663101f1451808725fdc218a395bf79690',
  '20261124_media_rights_catalog.sql': '65cd4c130d4577101cb832d4b29f2022a85a19c9b8df92c2d1f99138affbcfa3',
  '20261124_topups_manual_fulfillment.sql': '580f4f85d256b8e4ce121402344efc4edc98a1daa50c4ab0bea00bef07084026',
  '20261124_project_staff_topups_permission.sql': '1534dadb39643259f7ecd7d8650a32723359658c585b741056900c3e5a1fef6e',
  '20261124_manual_payment_intents.sql': 'eefb3c3c5090ef1bd4889bb1a173cb2198b1edcba4e6e02663e971d7393afe16',
  '20261124_project_staff_payments_permission.sql': '37ee2567399a7b7380ee53e6ddcf5e3f6a22890f64857826b4ff9f510fd73565'
});

const APPROVED_MIGRATION_FILES = Object.freeze(Object.keys(APPROVED_MIGRATION_CHECKSUMS));

// Recovered historical rows are preserved as ledger metadata only. Their SQL
// is deliberately absent from the current migration inventory and is never replayed.
// The former partial outbox migration is included because its ledger insert and
// schema/data changes were committed in one transaction; its historical row
// count is not recoverable, so it must be preserved rather than replayed.
const PRESERVED_LEGACY_MIGRATION_VERSIONS = Object.freeze([
  '000_staging_bootstrap',
  '008_customer_bot_transport_mode',
  '009_customer_inbox_lease_owner',
  '010_customer_webhook_processor',
  '20261122_cloudflare_customer_queue_outbox',
  '20261123_cancel_non_cloudflare_outbox'
]);
const PRESERVED_LEGACY_MIGRATION_SET = new Set(PRESERVED_LEGACY_MIGRATION_VERSIONS);

function getMigrationChecksum(sql) {
  if (typeof sql !== 'string') {
    throw new TypeError('Migration SQL must be a string');
  }
  return crypto.createHash('sha256').update(sql, 'utf8').digest('hex');
}

function assertApprovedMigrationChecksum(filename, sql, checksumManifest = APPROVED_MIGRATION_CHECKSUMS) {
  const expected = checksumManifest[filename];
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error('Migration ' + filename + ' has no valid approved SHA-256 checksum');
  }
  const actual = getMigrationChecksum(sql);
  if (actual !== expected) {
    throw new Error('Migration checksum mismatch for ' + filename + ': source SQL differs from the reviewed baseline');
  }
  return actual;
}

function listMigrationFiles(directory, fsApi = fs, approvedFiles = APPROVED_MIGRATION_FILES) {
  if (!Array.isArray(approvedFiles) ||
      new Set(approvedFiles).size !== approvedFiles.length ||
      approvedFiles.some(name => typeof name !== 'string' || !/^\d+_[a-z0-9_-]+\.sql$/i.test(name))) {
    throw new TypeError('Approved migration files must be a unique array of numbered SQL filenames');
  }

  const actual = fsApi.readdirSync(directory)
    .filter(name => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
    .sort((a, b) => a.localeCompare(b, 'en'));
  const expected = [...approvedFiles].sort((a, b) => a.localeCompare(b, 'en'));
  const missing = expected.filter(name => !actual.includes(name));
  const unexpected = actual.filter(name => !expected.includes(name));

  if (missing.length || unexpected.length) {
    throw new Error(
      'Migration inventory mismatch. Missing approved files: ' + (missing.join(', ') || 'none') +
      '; unexpected SQL files: ' + (unexpected.join(', ') || 'none')
    );
  }

  return [...approvedFiles];
}

function extractMigrationBody(sql, filename) {
  const start = sql.match(/^\s*(?:--[^\r\n]*(?:\r?\n|$)\s*)*BEGIN\s*;/i);
  const end = /\bCOMMIT\s*;\s*$/i;
  if (!start || !end.test(sql)) {
    throw new Error('Migration ' + filename + ' must begin with BEGIN and end with COMMIT');
  }
  const body = sql.slice(start[0].length).replace(end, '').trim();
  if (!body) throw new Error('Migration ' + filename + ' has an empty body');
  return body;
}

async function buildMigrationPreflight({
  pool,
  migrationsDir = __dirname,
  fsApi = fs,
  approvedMigrationFiles = APPROVED_MIGRATION_FILES,
  approvedMigrationChecksums = APPROVED_MIGRATION_CHECKSUMS
}) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool is required');
  }

  const client = await pool.connect();
  try {
    // This path deliberately performs SELECT statements only. It does not
    // acquire advisory locks, create the ledger, or execute migration SQL.
    const ledgerTable = await client.query(
      "SELECT to_regclass('public.schema_migrations') AS table_name"
    );
    if (!ledgerTable.rows[0]?.table_name) {
      const applicationTables = await client.query(
        "SELECT tablename FROM pg_catalog.pg_tables " +
        "WHERE schemaname = 'public' AND tablename <> 'schema_migrations' " +
        "ORDER BY tablename"
      );
      const blockers = applicationTables.rows.length
        ? ['schema_migrations ledger is missing while public application tables already exist (' +
          applicationTables.rows.map(row => row.tablename).join(', ') +
          '); refuse bootstrap and require a reviewed legacy-upgrade path']
        : ['schema_migrations ledger does not exist'];
      return {
        mode: 'preflight_only', readOnly: true,
        canRunMigrations: false, hasPendingMigrations: false, isFullyMigrated: false,
        blockers, pending: [], verified: [], preservedLegacy: []
      };
    }

    const checksumColumn = await client.query(
      "SELECT 1 FROM information_schema.columns " +
      "WHERE table_schema = 'public' AND table_name = 'schema_migrations' " +
      "AND column_name = 'checksum'"
    );
    if (checksumColumn.rowCount !== 1) {
      return {
        mode: 'preflight_only', readOnly: true,
        canRunMigrations: false, hasPendingMigrations: false, isFullyMigrated: false,
        blockers: ['schema_migrations.checksum column is missing'], pending: [],
        verified: [], preservedLegacy: []
      };
    }

    const files = listMigrationFiles(migrationsDir, fsApi, approvedMigrationFiles);
    const ledger = await client.query(
      'SELECT version, checksum FROM schema_migrations ORDER BY version'
    );
    const applicationTables = await client.query(
      "SELECT tablename FROM pg_catalog.pg_tables " +
      "WHERE schemaname = 'public' AND tablename <> 'schema_migrations' " +
      "ORDER BY tablename"
    );
    const byVersion = new Map();
    const blockers = [];
    const verified = [];
    const pending = [];
    const preservedLegacy = [];

    for (const row of ledger.rows) {
      if (!row || typeof row.version !== 'string' || !row.version.trim()) {
        blockers.push('ledger contains a malformed version row');
        continue;
      }
      if (byVersion.has(row.version)) {
        blockers.push('duplicate ledger version: ' + row.version);
        continue;
      }
      byVersion.set(row.version, row.checksum);
    }

    for (const [version, checksum] of byVersion) {
      if (PRESERVED_LEGACY_MIGRATION_SET.has(version)) {
        if (checksum !== null) blockers.push('preserved historical row has a checksum: ' + version);
        else preservedLegacy.push(version);
      } else if (!files.some(filename => filename.replace(/\.sql$/i, '') === version)) {
        blockers.push('unrecognized ledger version: ' + version);
      }
    }

    for (const version of PRESERVED_LEGACY_MIGRATION_VERSIONS) {
      if (!byVersion.has(version)) blockers.push('expected preserved historical row is missing: ' + version);
    }

    for (const filename of files) {
      const version = filename.replace(/\.sql$/i, '');
      const sql = fsApi.readFileSync(path.join(migrationsDir, filename), 'utf8');
      let checksum;
      try {
        checksum = assertApprovedMigrationChecksum(filename, sql, approvedMigrationChecksums);
        extractMigrationBody(sql, filename);
      } catch (error) {
        blockers.push(filename + ': ' + error.message);
        continue;
      }

      if (!byVersion.has(version)) {
        pending.push({ version, filename, checksum });
      } else if (byVersion.get(version) === null) {
        blockers.push('manifest ledger row has no checksum: ' + version);
      } else if (byVersion.get(version) !== checksum) {
        blockers.push('ledger checksum mismatch: ' + version);
      } else {
        verified.push(version);
      }
    }

    if (pending.some(item => item.filename === '000_neural_factory_core_schema.sql') &&
        applicationTables.rows.length > 0) {
      blockers.push(
        'Core bootstrap refused: public application tables already exist (' +
        applicationTables.rows.map(row => row.tablename).join(', ') +
        '); use a reviewed legacy-upgrade path'
      );
    }

    const hasBlockers = blockers.length > 0;
    const hasPendingMigrations = pending.length > 0;

    return {
      mode: 'preflight_only',
      readOnly: true,
      canRunMigrations: !hasBlockers,
      hasPendingMigrations,
      isFullyMigrated: !hasBlockers && !hasPendingMigrations,
      inventoryCount: files.length,
      ledgerCount: ledger.rows.length,
      blockers, verified, pending, preservedLegacy
    };
  } finally {
    client.release();
  }
}

function createMigrationRunner({
  pool,
  migrationsDir = __dirname,
  fsApi = fs,
  logger = console,
  approvedMigrationFiles = APPROVED_MIGRATION_FILES,
  approvedMigrationChecksums = APPROVED_MIGRATION_CHECKSUMS
}) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool is required');
  }

  return {
    async run() {
      const client = await pool.connect();
      let lockAcquired = false;
      const applied = [];
      const skipped = [];
      const legacyChecksumRows = [];

      try {
        const lock = await client.query(
          'SELECT pg_try_advisory_lock($1, $2) AS locked',
          [LOCK_KEY_1, LOCK_KEY_2]
        );
        lockAcquired = lock.rows[0]?.locked === true;
        if (!lockAcquired) throw new Error('Another migration runner is already active');

        const ledgerTable = await client.query(
          "SELECT to_regclass('public.schema_migrations') AS table_name"
        );
        if (!ledgerTable.rows[0]?.table_name) {
          // Do not even create the migration ledger on top of a populated
          // application schema. Legacy upgrades require a separate reviewed path.
          const applicationTables = await client.query(
            "SELECT tablename FROM pg_catalog.pg_tables " +
            "WHERE schemaname = 'public' ORDER BY tablename"
          );
          if (applicationTables.rows.length > 0) {
            throw new Error(
              'Core bootstrap refused: migration ledger is missing while public tables already exist (' +
              applicationTables.rows.map(row => row.tablename).join(', ') +
              '); use a reviewed legacy-upgrade path'
            );
          }
          // A genuinely fresh database has no history to reconcile. Create the
          // ledger with checksum support before applying the first migration.
          await client.query(
            'CREATE TABLE schema_migrations (' +
            'version TEXT PRIMARY KEY, description TEXT NOT NULL, ' +
            'applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), checksum TEXT)'
          );
        } else {
          const checksumColumn = await client.query(
            "SELECT 1 FROM information_schema.columns " +
            "WHERE table_schema = 'public' AND table_name = 'schema_migrations' " +
            "AND column_name = 'checksum'"
          );
          if (checksumColumn.rowCount !== 1) {
            throw new Error(
              'Existing migration ledger has no checksum column; reviewed reconciliation is required before any schema change'
            );
          }
        }

        const files = listMigrationFiles(migrationsDir, fsApi, approvedMigrationFiles);
        const knownVersions = new Set(files.map(filename => filename.replace(/\.sql$/i, '')));
        const ledger = await client.query(
          'SELECT version, checksum FROM schema_migrations ORDER BY version'
        );
        const preservedLegacyRows = ledger.rows
          .filter(row => PRESERVED_LEGACY_MIGRATION_SET.has(row.version));
        const legacyRowsWithChecksums = preservedLegacyRows
          .filter(row => row.checksum != null)
          .map(row => row.version);
        if (legacyRowsWithChecksums.length) {
          throw new Error(
            'Preserved legacy migration rows must remain checksum-less until separately reviewed: ' +
            legacyRowsWithChecksums.join(', ')
          );
        }
        const unrecognizedLedgerRows = ledger.rows
          .filter(row => !knownVersions.has(row.version) && !PRESERVED_LEGACY_MIGRATION_SET.has(row.version))
          .map(row => row.version);
        if (unrecognizedLedgerRows.length) {
          throw new Error(
            'Unreconciled migration ledger entries block all migrations: ' +
            unrecognizedLedgerRows.join(', ')
          );
        }

        for (const filename of files) {
          const version = filename.replace(/\.sql$/i, '');
          const sql = fsApi.readFileSync(path.join(migrationsDir, filename), 'utf8');
          const checksum = assertApprovedMigrationChecksum(filename, sql, approvedMigrationChecksums);
          const existing = await client.query(
            'SELECT version, checksum FROM schema_migrations WHERE version = $1',
            [version]
          );

          if (existing.rowCount > 0) {
            const recorded = existing.rows[0].checksum;
            if (recorded === null) {
              legacyChecksumRows.push(version);
              throw new Error(
                'Legacy migration has no recorded checksum and requires schema reconciliation before continuing: ' +
                version
              );
            } else if (typeof recorded !== 'string' || recorded !== checksum) {
              throw new Error('Migration checksum mismatch for ' + version + ': database ledger differs from reviewed SQL');
            }
            skipped.push(version);
            continue;
          }

          if (filename === '000_neural_factory_core_schema.sql') {
            const applicationTables = await client.query(
              "SELECT tablename FROM pg_catalog.pg_tables " +
              "WHERE schemaname = 'public' AND tablename <> 'schema_migrations' " +
              "ORDER BY tablename"
            );
            if (applicationTables.rows.length > 0) {
              throw new Error(
                'Core bootstrap refused: public application tables already exist (' +
                applicationTables.rows.map(row => row.tablename).join(', ') +
                '); use a reviewed legacy-upgrade path'
              );
            }
          }

          const body = extractMigrationBody(sql, filename);
          try {
            await client.query('BEGIN');
            await client.query(body);
            await client.query(
              'UPDATE schema_migrations SET checksum = $2 WHERE version = $1 AND checksum IS NULL',
              [version, checksum]
            );
            await client.query(
              'INSERT INTO schema_migrations(version, description, checksum) ' +
              'VALUES ($1, $2, $3) ON CONFLICT (version) DO NOTHING',
              [version, 'Applied migration file ' + filename, checksum]
            );
            const recorded = await client.query(
              'SELECT checksum FROM schema_migrations WHERE version = $1',
              [version]
            );
            if (recorded.rowCount !== 1 || recorded.rows[0].checksum !== checksum) {
              throw new Error('Migration ledger checksum was not committed consistently for ' + version);
            }
            await client.query('COMMIT');
            applied.push(version);
            logger.log('Migration applied: ' + version);
          } catch (error) {
            try { await client.query('ROLLBACK'); } catch (_) {}
            throw new Error('Migration ' + version + ' failed: ' + error.message, { cause: error });
          }
        }

        return {
          applied,
          skipped,
          legacyChecksumRows,
          preservedLegacyRows: preservedLegacyRows.map(row => row.version)
        };
      } finally {
        if (lockAcquired) {
          try {
            await client.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_KEY_1, LOCK_KEY_2]);
          } catch (error) {
            logger.error('Could not release migration advisory lock:', error.message);
          }
        }
        client.release();
      }
    }
  };
}

function parseDatabaseTarget(value, name) {
  if (!value) throw new Error(name + ' is required. Refusing migration.');
  let url;
  try { url = new URL(value); }
  catch { throw new Error(name + ' is invalid. Refusing migration.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error(name + ' must use PostgreSQL. Refusing migration.');
  }
  return {
    host: url.hostname.toLowerCase(),
    database: url.pathname.replace(/^\//, ''),
    username: decodeURIComponent(url.username)
  };
}

function validateMigrationTargets(env = process.env) {
  const app = parseDatabaseTarget(env.STAGING_DATABASE_URL, 'STAGING_DATABASE_URL');
  const owner = parseDatabaseTarget(env.STAGING_OWNER_DATABASE_URL, 'STAGING_OWNER_DATABASE_URL');
  const production = parseDatabaseTarget(env.DATABASE_URL, 'DATABASE_URL');

  if (app.host !== owner.host || app.database !== owner.database) {
    throw new Error('Staging application and owner connections must target the same endpoint and database.');
  }
  if (owner.username !== 'neondb_owner') {
    throw new Error('Staging migration connection must use neondb_owner.');
  }
  if (app.host === production.host && app.database === production.database) {
    throw new Error('Staging target matches DATABASE_URL. Refusing migration.');
  }
  return { stagingOwnerUrl: env.STAGING_OWNER_DATABASE_URL };
}

function createMigrationPoolOptions(env = process.env) {
  const { stagingOwnerUrl } = validateMigrationTargets(env);
  return {
    connectionString: stripPostgresSslConnectionStringOptions(stagingOwnerUrl),
    ssl: getPostgresSslConfig(env),
    max: 1,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000
  };
}

async function main() {
  const { Pool } = require('pg');
  const pool = new Pool(createMigrationPoolOptions());
  try {
    const identity = await pool.query('SELECT current_database() AS db, current_user AS role');
    if (identity.rows[0]?.db !== 'neondb' || identity.rows[0]?.role !== 'neondb_owner') {
      throw new Error('Refusing migration: expected neondb and neondb_owner.');
    }
    console.log('Verified staging database and owner role.');
    if (process.argv.includes('--preflight-only')) {
      const plan = await buildMigrationPreflight({ pool });
      console.log('Migration preflight (read-only):', JSON.stringify(plan, null, 2));
      if (!plan.canRunMigrations) process.exitCode = 2;
      return;
    }
    const result = await createMigrationRunner({ pool }).run();
    console.log('Database migrations complete:', JSON.stringify(result));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error('DATABASE MIGRATION FAILED:', error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  APPROVED_MIGRATION_FILES,
  APPROVED_MIGRATION_CHECKSUMS,
  PRESERVED_LEGACY_MIGRATION_VERSIONS,
  assertApprovedMigrationChecksum,
  buildMigrationPreflight,
  createMigrationPoolOptions,
  createMigrationRunner,
  extractMigrationBody,
  getMigrationChecksum,
  listMigrationFiles,
  validateMigrationTargets
};
