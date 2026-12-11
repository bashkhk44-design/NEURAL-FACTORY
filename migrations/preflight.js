'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  APPROVED_MIGRATION_FILES,
  APPROVED_MIGRATION_CHECKSUMS,
  LEGACY_LEDGER_SCHEMA_CHECKS,
  assertApprovedMigrationChecksum,
  extractMigrationBody,
  listMigrationFiles,
  createMigrationPoolOptions
} = require('./runner');

async function buildMigrationPreflight({
  pool,
  migrationsDir = __dirname,
  fsApi = fs,
  approvedMigrationFiles = APPROVED_MIGRATION_FILES,
  approvedMigrationChecksums = APPROVED_MIGRATION_CHECKSUMS,
  legacySchemaChecks = LEGACY_LEDGER_SCHEMA_CHECKS
} = {}) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool is required');
  }

  const client = await pool.connect();
  let readOnlyTransactionStarted = false;
  try {
    await client.query('BEGIN READ ONLY');
    readOnlyTransactionStarted = true;

    const blockers = [];
    const verified = [];
    const pending = [];
    const preservedLegacy = [];

    const ledgerTable = await client.query(
      "SELECT to_regclass('public.schema_migrations') AS table_name"
    );
    if (!ledgerTable.rows[0]?.table_name) {
      const tables = await client.query(
        "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations' ORDER BY tablename"
      );
      blockers.push(tables.rows.length
        ? 'Migration ledger is missing while application tables exist; reviewed legacy-upgrade path required'
        : 'Migration ledger is missing');
      return result();
    }

    const checksumColumn = await client.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'schema_migrations' AND column_name = 'checksum'"
    );
    if (checksumColumn.rowCount !== 1) {
      blockers.push('schema_migrations.checksum column is missing');
      return result();
    }

    const files = listMigrationFiles(migrationsDir, fsApi, approvedMigrationFiles);
    const ledger = await client.query(
      'SELECT version, checksum FROM schema_migrations ORDER BY version'
    );
    const byVersion = new Map();

    for (const row of ledger.rows) {
      if (!row || typeof row.version !== 'string' || !row.version.trim()) {
        blockers.push('Ledger contains a malformed version row');
      } else if (byVersion.has(row.version)) {
        blockers.push('Duplicate ledger version: ' + row.version);
      } else {
        byVersion.set(row.version, row.checksum);
      }
    }

    for (const [version, checksum] of byVersion) {
      if (Object.prototype.hasOwnProperty.call(legacySchemaChecks, version)) {
        if (checksum !== null) {
          blockers.push('Historical ledger row unexpectedly has a checksum: ' + version);
          continue;
        }
        const verification = await client.query(legacySchemaChecks[version]);
        if (verification.rowCount !== 1 || verification.rows[0]?.verified !== true) {
          blockers.push('Historical schema verification failed: ' + version);
        } else {
          preservedLegacy.push(version);
        }
      } else if (!files.some(file => file.replace(/\.sql$/i, '') === version)) {
        blockers.push('Unrecognized ledger version: ' + version);
      }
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
        blockers.push('Manifest ledger row has no checksum: ' + version);
      } else if (byVersion.get(version) !== checksum) {
        blockers.push('Ledger checksum mismatch: ' + version);
      } else {
        verified.push(version);
      }
    }

    return {
      mode: 'preflight_only',
      readOnly: true,
      preflightPassed: blockers.length === 0,
      migrationExecutionAuthorized: false,
      hasPendingMigrations: pending.length > 0,
      isFullyMigrated: blockers.length === 0 && pending.length === 0,
      inventoryCount: files.length,
      ledgerCount: ledger.rows.length,
      blockers,
      verified,
      pending,
      preservedLegacy
    };

    function result() {
      return {
        mode: 'preflight_only',
        readOnly: true,
        preflightPassed: false,
        migrationExecutionAuthorized: false,
        hasPendingMigrations: false,
        isFullyMigrated: false,
        blockers,
        verified,
        pending,
        preservedLegacy
      };
    }
  } finally {
    try {
      if (readOnlyTransactionStarted) await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  }
}

async function main() {
  require('dotenv').config();
  const { Pool } = require('pg');
  const pool = new Pool(createMigrationPoolOptions());
  try {
    const identity = await pool.query(
      'SELECT current_database() AS db, current_user AS role'
    );
    if (identity.rows[0]?.db !== 'neondb' || identity.rows[0]?.role !== 'neondb_owner') {
      throw new Error('Preflight refused: expected neondb and neondb_owner.');
    }
    const report = await buildMigrationPreflight({ pool });
    console.log(JSON.stringify(report, null, 2));
    if (!report.isFullyMigrated) process.exitCode = 2;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error('MIGRATION PREFLIGHT FAILED:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { buildMigrationPreflight };
