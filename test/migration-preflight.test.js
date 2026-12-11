'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildMigrationPreflight } = require('../migrations/preflight');
const { LEGACY_LEDGER_SCHEMA_CHECKS, getMigrationChecksum } = require('../migrations/runner');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-preflight-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sql = 'BEGIN; SELECT 1; COMMIT;';
  fs.writeFileSync(path.join(dir, '001_test.sql'), sql);
  return { dir, sql };
}

function mockPool({ ledgerExists = true, checksumColumn = true, tables = [], rows = [] } = {}) {
  const calls = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      if (Object.values(LEGACY_LEDGER_SCHEMA_CHECKS).includes(sql)) return { rows: [{ verified: true }], rowCount: 1 };
      if (sql.includes('to_regclass')) return { rows: [{ table_name: ledgerExists ? 'schema_migrations' : null }], rowCount: 1 };
      if (sql.startsWith("SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'schema_migrations'")) return { rows: checksumColumn ? [{ '?column?': 1 }] : [], rowCount: checksumColumn ? 1 : 0 };
      if (sql.startsWith('SELECT tablename FROM pg_catalog.pg_tables')) return { rows: tables.map(tablename => ({ tablename })), rowCount: tables.length };
      if (sql.includes('SELECT version, checksum')) return { rows, rowCount: rows.length };
      return { rows: [{ verified: true }], rowCount: 1 };
    },
    release() { calls.push('RELEASE'); }
  };
  return { pool: { async connect() { return client; } }, calls };
}

test('preflight opens a READ ONLY transaction and uses SELECT-only statements', async (t) => {
  const f = fixture(t);
  const checksum = getMigrationChecksum(f.sql);
  const mock = mockPool({ rows: [{ version: '001_test', checksum }] });
  const report = await buildMigrationPreflight({
    pool: mock.pool,
    migrationsDir: f.dir,
    approvedMigrationFiles: ['001_test.sql'],
    approvedMigrationChecksums: { '001_test.sql': checksum }
  });
  assert.equal(report.readOnly, true);
  assert.equal(report.preflightPassed, true);
  assert.equal(report.migrationExecutionAuthorized, false);
  assert.equal(report.isFullyMigrated, true);
  assert.deepEqual(report.verified, ['001_test']);
  assert.equal(mock.calls[0], 'BEGIN READ ONLY');
  assert.equal(mock.calls.at(-2), 'ROLLBACK');
  const statements = mock.calls.filter(sql => !['BEGIN READ ONLY', 'ROLLBACK', 'RELEASE'].includes(sql));
  assert.ok(statements.length > 0);
  for (const sql of statements) {
    assert.match(sql.trim(), /^SELECT\b/i, 'unexpected non-SELECT statement: ' + sql);
  }
});

test('missing ledger with existing application tables blocks without writes', async (t) => {
  const f = fixture(t);
  const mock = mockPool({ ledgerExists: false, tables: ['clients'] });
  const report = await buildMigrationPreflight({ pool: mock.pool, migrationsDir: f.dir, approvedMigrationFiles: ['001_test.sql'], approvedMigrationChecksums: { '001_test.sql': getMigrationChecksum(f.sql) } });
  assert.equal(report.preflightPassed, false);
  assert.match(report.blockers[0], /application tables exist/);
  assert.ok(mock.calls.includes('BEGIN READ ONLY'));
  assert.ok(mock.calls.includes('ROLLBACK'));
  assert.ok(mock.calls.every(sql => ['BEGIN READ ONLY', 'ROLLBACK', 'RELEASE'].includes(sql) || /^SELECT\b/i.test(sql.trim())));
});

test('missing checksum column blocks without writes', async (t) => {
  const f = fixture(t);
  const mock = mockPool({ checksumColumn: false });
  const report = await buildMigrationPreflight({ pool: mock.pool, migrationsDir: f.dir, approvedMigrationFiles: ['001_test.sql'], approvedMigrationChecksums: { '001_test.sql': require('../migrations/runner').getMigrationChecksum(f.sql) } });
  assert.equal(report.preflightPassed, false);
  assert.match(report.blockers[0], /checksum column is missing/);
});


test('pending migrations pass diagnostics but never authorize execution', async (t) => {
  const f = fixture(t);
  const checksum = getMigrationChecksum(f.sql);
  const mock = mockPool({ rows: [] });
  const report = await buildMigrationPreflight({
    pool: mock.pool,
    migrationsDir: f.dir,
    approvedMigrationFiles: ['001_test.sql'],
    approvedMigrationChecksums: { '001_test.sql': checksum }
  });
  assert.equal(report.preflightPassed, true);
  assert.equal(report.migrationExecutionAuthorized, false);
  assert.equal(report.hasPendingMigrations, true);
  assert.equal(report.isFullyMigrated, false);
  assert.equal(report.pending.length, 1);
});

test('all configured legacy schema verification queries are SELECT-only', async () => {
  for (const [version, sql] of Object.entries(LEGACY_LEDGER_SCHEMA_CHECKS)) {
    assert.match(sql.trim(), /^SELECT\b/i, version + ' must be a SELECT');

  }
});

test('legacy schema verification executes read-only and preserves the historical row', async (t) => {
  const f = fixture(t);
  const checksum = getMigrationChecksum(f.sql);
  const legacyVersion = Object.keys(LEGACY_LEDGER_SCHEMA_CHECKS)[0];
  const mock = mockPool({ rows: [
    { version: legacyVersion, checksum: null },
    { version: '001_test', checksum }
  ] });
  const report = await buildMigrationPreflight({
    pool: mock.pool,
    migrationsDir: f.dir,
    approvedMigrationFiles: ['001_test.sql'],
    approvedMigrationChecksums: { '001_test.sql': checksum }
  });
  assert.deepEqual(report.preservedLegacy, [legacyVersion]);
  assert.equal(mock.calls[0], 'BEGIN READ ONLY');
  assert.equal(mock.calls.at(-2), 'ROLLBACK');
  const statements = mock.calls.filter(sql => !['BEGIN READ ONLY', 'ROLLBACK', 'RELEASE'].includes(sql));
  for (const sql of statements) {
    assert.match(sql.trim(), /^SELECT\b/i, 'unexpected non-SELECT statement: ' + sql);
  }
});
