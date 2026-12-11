'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const {
  APPROVED_MIGRATION_FILES,
  LEGACY_LEDGER_SCHEMA_CHECKS
} = require('../migrations/runner');
const { buildMigrationPreflight } = require('../migrations/preflight');

function databasePool(t) {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    t.skip('requires the disposable PostgreSQL service configured by the database-migration CI job');
    return null;
  }
  const pool = new Pool({
    connectionString,
    ssl: false,
    max: 1,
    connectionTimeoutMillis: 5000
  });
  t.after(async () => pool.end());
  return pool;
}

test('every legacy migration schema check executes on real PostgreSQL in a read-only transaction', async (t) => {
  const pool = databasePool(t);
  if (!pool) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    for (const [version, sql] of Object.entries(LEGACY_LEDGER_SCHEMA_CHECKS)) {
      const result = await client.query(sql);
      assert.equal(result.rowCount, 1, version + ' must return exactly one verification row');
      assert.equal(typeof result.rows[0]?.verified, 'boolean',
        version + ' must return a boolean verification result');
    }
  } finally {
    client.release();
  }
});

test('read-only preflight verifies the complete migration manifest on disposable PostgreSQL', async (t) => {
  const pool = databasePool(t);
  if (!pool) return;

  const client = await pool.connect();
  try {
    const readOnlyPool = {
      async connect() {
        return {
          async query(sql, ...args) {
            const result = await client.query(sql, ...args);
            if (sql === 'BEGIN READ ONLY') {
              const state = await client.query('SHOW transaction_read_only');
              assert.equal(state.rows[0]?.transaction_read_only, 'on',
                'preflight must enforce transaction_read_only at the PostgreSQL connection');
            }
            return result;
          },
          release() {}
        };
      }
    };
    const report = await buildMigrationPreflight({ pool: readOnlyPool });
    assert.equal(report.mode, 'preflight_only');
    assert.equal(report.readOnly, true);
    assert.equal(report.migrationExecutionAuthorized, false);
    assert.equal(report.preflightPassed, true, JSON.stringify(report.blockers));
    assert.equal(report.isFullyMigrated, true, JSON.stringify(report));
    assert.deepEqual(report.blockers, []);
    assert.deepEqual(report.pending, []);
    assert.equal(report.inventoryCount, APPROVED_MIGRATION_FILES.length);
    assert.equal(report.verified.length, APPROVED_MIGRATION_FILES.length);
  } finally {
    try {
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  }
});
