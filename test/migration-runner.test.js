'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  APPROVED_MIGRATION_FILES,
  APPROVED_MIGRATION_CHECKSUMS,
  assertApprovedMigrationChecksum,
  buildMigrationPreflight,
  createMigrationPoolOptions,
  createMigrationRunner,
  extractMigrationBody,
  getMigrationChecksum,
  listMigrationFiles,
  validateMigrationTargets
} = require('../migrations/runner');

function makePool({
  locked = true,
  failLedger = false,
  initialLedger = {},
  ledgerExists = true,
  checksumColumnExists = true,
  applicationTables = []
} = {}) {
  const applied = new Map(Object.entries(initialLedger));
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ locked }], rowCount: 1 };
      }
      if (sql.includes('to_regclass')) {
        return { rows: [{ table_name: ledgerExists ? 'schema_migrations' : null }], rowCount: 1 };
      }
      if (sql.includes('information_schema.columns') && sql.includes("column_name = 'checksum'")) {
        return { rows: checksumColumnExists ? [{ '?column?': 1 }] : [], rowCount: checksumColumnExists ? 1 : 0 };
      }
      if (sql.includes('FROM pg_catalog.pg_tables')) {
        return { rows: applicationTables.map(tablename => ({ tablename })), rowCount: applicationTables.length };
      }
      if (sql.includes('SELECT version, checksum FROM schema_migrations ORDER BY version')) {
        return {
          rows: [...applied.entries()].map(([version, checksum]) => ({ version, checksum })),
          rowCount: applied.size
        };
      }
      if (sql.includes('SELECT version, checksum FROM schema_migrations')) {
        const checksum = applied.get(params[0]);
        return {
          rows: applied.has(params[0]) ? [{ version: params[0], checksum }] : [],
          rowCount: applied.has(params[0]) ? 1 : 0
        };
      }
      if (sql.includes('UPDATE schema_migrations SET checksum')) {
        if (applied.has(params[0]) && applied.get(params[0]) === null) {
          applied.set(params[0], params[1]);
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('INSERT INTO schema_migrations')) {
        if (failLedger) throw new Error('Simulated ledger failure');
        if (!applied.has(params[0])) applied.set(params[0], params[2]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('SELECT checksum FROM schema_migrations')) {
        const checksum = applied.get(params[0]);
        return {
          rows: applied.has(params[0]) ? [{ checksum }] : [],
          rowCount: applied.has(params[0]) ? 1 : 0
        };
      }
      return { rows: [], rowCount: 0 };
    },
    release() { calls.push({ released: true }); }
  };
  return { pool: { async connect() { return client; } }, applied, calls };
}

function createFixture(t, filename = '001_test_foundation.sql', sql = '-- fixture\nBEGIN; SELECT 1; COMMIT;') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'neural-migrations-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, filename), sql);
  return { directory, filename, sql };
}


test('existing legacy ledger without checksum column blocks before any DDL or migration SQL', async (t) => {
  const fixture = createFixture(t);
  const mock = makePool({ checksumColumnExists: false });
  const runner = createMigrationRunner({
    pool: mock.pool,
    migrationsDir: fixture.directory,
    approvedMigrationFiles: [fixture.filename],
    approvedMigrationChecksums: { [fixture.filename]: getMigrationChecksum(fixture.sql) },
    logger: { log() {}, warn() {}, error() {} }
  });

  await assert.rejects(runner.run(), /no checksum column; reviewed reconciliation is required/);
  assert.equal(mock.calls.some(call => typeof call.sql === 'string' && /CREATE TABLE|ALTER TABLE/.test(call.sql)), false);
  assert.equal(mock.calls.some(call => call.sql === 'BEGIN'), false);
  assert.equal(mock.calls.some(call => typeof call.sql === 'string' && call.sql.includes('INSERT INTO schema_migrations')), false);
});

test('fresh database creates a checksum-capable ledger before applying approved migrations', async (t) => {
  const fixture = createFixture(t);
  const mock = makePool({ ledgerExists: false });
  const runner = createMigrationRunner({
    pool: mock.pool,
    migrationsDir: fixture.directory,
    approvedMigrationFiles: [fixture.filename],
    approvedMigrationChecksums: { [fixture.filename]: getMigrationChecksum(fixture.sql) },
    logger: { log() {}, warn() {}, error() {} }
  });

  const result = await runner.run();
  assert.deepEqual(result.applied, ['001_test_foundation']);
  assert.equal(mock.calls.some(call => /CREATE TABLE schema_migrations/.test(call.sql)), true);
  assert.equal(mock.calls.some(call => /ALTER TABLE schema_migrations/.test(call.sql)), false);
});

test('migration runner applies approved files once and records their checksum', async (t) => {
  const fixture = createFixture(t);
  const checksums = { [fixture.filename]: getMigrationChecksum(fixture.sql) };
  const mock = makePool();
  const runner = createMigrationRunner({
    pool: mock.pool,
    migrationsDir: fixture.directory,
    approvedMigrationFiles: [fixture.filename],
    approvedMigrationChecksums: checksums,
    logger: { log() {}, warn() {}, error() {} }
  });

  const first = await runner.run();
  const second = await runner.run();

  assert.deepEqual(first.applied, ['001_test_foundation']);
  assert.deepEqual(second.skipped, ['001_test_foundation']);
  assert.equal(mock.applied.get('001_test_foundation'), checksums[fixture.filename]);
  assert.equal(mock.calls.filter(call => call.sql === 'BEGIN').length, 1);
  assert.equal(mock.calls.filter(call => call.sql === 'COMMIT').length, 1);
  assert.equal(mock.calls.filter(call => call.sql === 'ROLLBACK').length, 0);
  assert.equal(mock.calls.filter(call => call.released).length, 2);
});

test('migration runner rolls back when ledger registration fails', async (t) => {
  const fixture = createFixture(t);
  const mock = makePool({ failLedger: true });
  const runner = createMigrationRunner({
    pool: mock.pool,
    migrationsDir: fixture.directory,
    approvedMigrationFiles: [fixture.filename],
    approvedMigrationChecksums: { [fixture.filename]: getMigrationChecksum(fixture.sql) },
    logger: { log() {}, warn() {}, error() {} }
  });

  await assert.rejects(runner.run(), /Simulated ledger failure/);
  assert.equal(mock.applied.size, 0);
  assert.equal(mock.calls.filter(call => call.sql === 'BEGIN').length, 1);
  assert.equal(mock.calls.filter(call => call.sql === 'ROLLBACK').length, 1);
  assert.equal(mock.calls.filter(call => call.sql === 'COMMIT').length, 0);
  assert.equal(mock.calls.filter(call => call.released).length, 1);
});

test('migration runner refuses to proceed when another runner owns the lock', async () => {
  const mock = makePool({ locked: false });
  const runner = createMigrationRunner({
    pool: mock.pool,
    migrationsDir: os.tmpdir(),
    approvedMigrationFiles: [],
    approvedMigrationChecksums: {},
    logger: { log() {}, warn() {}, error() {} }
  });
  await assert.rejects(runner.run(), /already active/);
  assert.equal(mock.calls.filter(call => call.released).length, 1);
});

test('migration inventory is exact, ordered, and rejects missing or unexpected SQL files', (t) => {
  const fixture = createFixture(t, '002_second.sql', 'BEGIN; SELECT 2; COMMIT;');
  fs.writeFileSync(path.join(fixture.directory, '001_first.sql'), 'BEGIN; SELECT 1; COMMIT;');
  fs.writeFileSync(path.join(fixture.directory, 'notes.txt'), 'ignored');
  const approved = ['001_first.sql', '002_second.sql'];

  assert.deepEqual(listMigrationFiles(fixture.directory, fs, approved), approved);
  fs.writeFileSync(path.join(fixture.directory, '003_unreviewed.sql'), 'BEGIN; SELECT 3; COMMIT;');
  assert.throws(
    () => listMigrationFiles(fixture.directory, fs, approved),
    /unexpected SQL files: 003_unreviewed\.sql/
  );
  fs.rmSync(path.join(fixture.directory, '003_unreviewed.sql'));
  fs.rmSync(path.join(fixture.directory, '002_second.sql'));
  assert.throws(
    () => listMigrationFiles(fixture.directory, fs, approved),
    /Missing approved files: 002_second\.sql/
  );
});

test('migration runner rejects source SQL that differs from the approved checksum', async (t) => {
  const fixture = createFixture(t);
  const mock = makePool();
  const runner = createMigrationRunner({
    pool: mock.pool,
    migrationsDir: fixture.directory,
    approvedMigrationFiles: [fixture.filename],
    approvedMigrationChecksums: { [fixture.filename]: '0'.repeat(64) },
    logger: { log() {}, warn() {}, error() {} }
  });
  await assert.rejects(runner.run(), /source SQL differs from the reviewed baseline/);
  assert.equal(mock.calls.some(call => call.sql === 'BEGIN'), false);
});

test('migration runner rejects a database ledger checksum that differs from reviewed SQL', async (t) => {
  const fixture = createFixture(t);
  const mock = makePool({ initialLedger: { '001_test_foundation': '0'.repeat(64) } });
  const runner = createMigrationRunner({
    pool: mock.pool,
    migrationsDir: fixture.directory,
    approvedMigrationFiles: [fixture.filename],
    approvedMigrationChecksums: { [fixture.filename]: getMigrationChecksum(fixture.sql) },
    logger: { log() {}, warn() {}, error() {} }
  });
  await assert.rejects(runner.run(), /database ledger differs from reviewed SQL/);
});

test('legacy ledger rows without checksums block migrations until schema reconciliation', async (t) => {
  const fixture = createFixture(t);
  const mock = makePool({ initialLedger: { '001_test_foundation': null } });
  const runner = createMigrationRunner({
    pool: mock.pool,
    migrationsDir: fixture.directory,
    approvedMigrationFiles: [fixture.filename],
    approvedMigrationChecksums: { [fixture.filename]: getMigrationChecksum(fixture.sql) },
    logger: { log() {}, warn() {}, error() {} }
  });
  await assert.rejects(runner.run(), /requires schema reconciliation before continuing/);
  assert.equal(mock.applied.get('001_test_foundation'), null);
  assert.equal(mock.calls.filter(call => call.sql === 'BEGIN').length, 0);
});

test('ledger entries outside the approved manifest block migrations', async (t) => {
  const fixture = createFixture(t);
  const mock = makePool({ initialLedger: { 'legacy_untracked_migration': 'a'.repeat(64) } });
  const runner = createMigrationRunner({
    pool: mock.pool,
    migrationsDir: fixture.directory,
    approvedMigrationFiles: [fixture.filename],
    approvedMigrationChecksums: { [fixture.filename]: getMigrationChecksum(fixture.sql) },
    logger: { log() {}, warn() {}, error() {} }
  });
  await assert.rejects(runner.run(), /Unreconciled migration ledger entries block all migrations/);
  assert.equal(mock.calls.filter(call => call.sql === 'BEGIN').length, 0);
});

test('the complete NEURAL-FACTORY migration inventory matches its reviewed checksums', () => {
  const directory = path.join(__dirname, '..', 'migrations');
  assert.deepEqual(listMigrationFiles(directory), [...APPROVED_MIGRATION_FILES]);
  for (const filename of APPROVED_MIGRATION_FILES) {
    const sql = fs.readFileSync(path.join(directory, filename), 'utf8');
    assert.equal(
      assertApprovedMigrationChecksum(filename, sql),
      APPROVED_MIGRATION_CHECKSUMS[filename],
      'reviewed checksum must match ' + filename
    );
  }
});

test('product engine migrations preserve dependency order and immutable registry finalization', () => {
  const index = name => APPROVED_MIGRATION_FILES.indexOf(name);
  assert.ok(index('20261123_product_engine_records.sql') < index('20261123_product_engine_conversation_sessions.sql'));
  assert.ok(index('20261123_product_engine_conversation_sessions.sql') < index('20261123_product_engine_conversation_outbox_fencing.sql'));
  assert.ok(index('20261123_product_engine_conversation_outbox_fencing.sql') < index('20261123_product_engine_result_notifications.sql'));
  assert.ok(index('20261124_product_capability_registry.sql') < index('20261125_deprecate_games_product.sql'));
  assert.ok(index('20261125_deprecate_games_product.sql') < index('20261126_immutable_registry_definitions.sql'));
});

test('only nine product engines are active and legacy Games remains a deprecated tombstone', () => {
  const registry = fs.readFileSync(path.join(__dirname, '..', 'migrations', '20261124_product_capability_registry.sql'), 'utf8');
  const games = fs.readFileSync(path.join(__dirname, '..', 'migrations', '20261123_product_games_engine.sql'), 'utf8');
  const deprecation = fs.readFileSync(path.join(__dirname, '..', 'migrations', '20261125_deprecate_games_product.sql'), 'utf8');
  // Historical migrations remain byte-for-byte immutable. Games is retired
  // only by the later additive deprecation migration.
  assert.match(registry, /\('games',1,'Games','بوتات الألعاب والمسابقات'\)/);
  assert.match(games, /CREATE TABLE IF NOT EXISTS product_games/i);
  assert.match(games, /CREATE TABLE IF NOT EXISTS product_game_sessions/i);
  assert.match(deprecation, /VALUES\s*\([\s\S]*?'games'[\s\S]*?'deprecated'/i);
  assert.match(deprecation, /ON CONFLICT \(product_key, version\) DO UPDATE\s+SET status = 'deprecated'/i);
});

test('migration SQL wrapper is extracted without nested transaction commands', () => {
  const body = extractMigrationBody('-- header\nBEGIN;\nCREATE TABLE example (id INTEGER);\nCOMMIT;', '001_example.sql');
  assert.match(body, /CREATE TABLE example/);
  assert.doesNotMatch(body, /^\s*BEGIN/i);
  assert.doesNotMatch(body, /COMMIT\s*;?\s*$/i);
});

test('foundation migration has balanced PL/pgSQL dollar delimiters and ownership checks', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '001_foundation_database.sql'), 'utf8');
  assert.equal((sql.match(/DO \$\$/g) || []).length, 3);
  assert.equal((sql.match(/END \$\$;/g) || []).length, 3);
  assert.doesNotMatch(sql, /DO \$(?:\s|\n)/);
  for (const constraint of [
    'telegram_bots_project_requires_client',
    'platform_jobs_project_requires_client',
    'ai_usage_project_requires_client',
    'platform_audit_project_requires_client'
  ]) {
    assert.ok(sql.includes(constraint), 'missing ownership constraint: ' + constraint);
  }
});

const stagingApp = 'postgresql://hyperdrive_user:secret@staging-endpoint.aws.neon.tech/neondb';
const stagingOwner = 'postgresql://neondb_owner:secret@staging-endpoint.aws.neon.tech/neondb';
const production = 'postgresql://hyperdrive_user:secret@production-endpoint.aws.neon.tech/neondb';

test('migration target validation accepts distinct staging and production endpoints', () => {
  const result = validateMigrationTargets({
    STAGING_DATABASE_URL: stagingApp,
    STAGING_OWNER_DATABASE_URL: stagingOwner,
    DATABASE_URL: production
  });
  assert.equal(result.stagingOwnerUrl, stagingOwner);
});

test('migration target validation requires all three database URLs', () => {
  assert.throws(() => validateMigrationTargets({
    STAGING_DATABASE_URL: stagingApp,
    STAGING_OWNER_DATABASE_URL: stagingOwner
  }), /DATABASE_URL is required/);
});

test('migration target validation rejects staging that matches production', () => {
  assert.throws(() => validateMigrationTargets({
    STAGING_DATABASE_URL: stagingApp,
    STAGING_OWNER_DATABASE_URL: stagingOwner,
    DATABASE_URL: stagingApp
  }), /matches DATABASE_URL/);
});

test('migration target validation rejects mismatched staging endpoints', () => {
  assert.throws(() => validateMigrationTargets({
    STAGING_DATABASE_URL: stagingApp,
    STAGING_OWNER_DATABASE_URL: stagingOwner.replace('staging-endpoint', 'other-endpoint'),
    DATABASE_URL: production
  }), /same endpoint and database/);
});

test('migration target validation rejects an unexpected owner role', () => {
  assert.throws(() => validateMigrationTargets({
    STAGING_DATABASE_URL: stagingApp,
    STAGING_OWNER_DATABASE_URL: stagingOwner.replace('neondb_owner', 'hyperdrive_user'),
    DATABASE_URL: production
  }), /must use neondb_owner/);
});

test('migration pool options use the owner target and explicit certificate verification', () => {
  const options = createMigrationPoolOptions({
    STAGING_DATABASE_URL: stagingApp,
    STAGING_OWNER_DATABASE_URL: stagingOwner + '?sslmode=require&application_name=neural',
    DATABASE_URL: production,
    DATABASE_SSL: 'require'
  });
  const parsed = new URL(options.connectionString);
  assert.equal(parsed.searchParams.has('sslmode'), false);
  assert.equal(parsed.searchParams.get('application_name'), 'neural');
  assert.equal(options.ssl, true);
  assert.equal(options.max, 1);
});

test('migration pool options disable TLS only when explicitly configured', () => {
  const options = createMigrationPoolOptions({
    STAGING_DATABASE_URL: stagingApp,
    STAGING_OWNER_DATABASE_URL: stagingOwner,
    DATABASE_URL: production,
    DATABASE_SSL: 'disable'
  });
  assert.equal(options.ssl, false);
});


test('migration runner preserves the exact six recovered historical rows without replay', async (t) => {
  const fixture = createFixture(t);
  const legacy = [
    '000_staging_bootstrap',
    '008_customer_bot_transport_mode',
    '009_customer_inbox_lease_owner',
    '010_customer_webhook_processor',
    '20261122_cloudflare_customer_queue_outbox',
    '20261123_cancel_non_cloudflare_outbox'
  ];
  const mock = makePool({ initialLedger: Object.fromEntries(legacy.map(version => [version, null])) });
  const runner = createMigrationRunner({
    pool: mock.pool,
    migrationsDir: fixture.directory,
    approvedMigrationFiles: [fixture.filename],
    approvedMigrationChecksums: { [fixture.filename]: getMigrationChecksum(fixture.sql) },
    logger: { log() {}, warn() {}, error() {} }
  });

  const result = await runner.run();
  assert.deepEqual(result.preservedLegacyRows.sort(), [...legacy].sort());
  assert.deepEqual(result.applied, ['001_test_foundation']);
  assert.equal(mock.calls.some(call => typeof call.sql === 'string' && legacy.some(version => call.sql.includes(version + '.sql'))), false);
});



test('preflight blocks when the migration ledger table is missing and releases the client', async () => {
  const mock = makePool({ ledgerExists: false });
  const plan = await buildMigrationPreflight({ pool: mock.pool });
  assert.equal(plan.mode, 'preflight_only');
  assert.equal(plan.readOnly, true);
  assert.equal(plan.canRunMigrations, false);
  assert.equal(plan.hasPendingMigrations, false);
  assert.equal(plan.isFullyMigrated, false);
  assert.deepEqual(plan.blockers, ['schema_migrations ledger does not exist']);
  assert.equal(mock.calls.filter(call => call.released).length, 1);
  assert.equal(mock.calls.some(call => /pg_try_advisory_lock|CREATE|ALTER|INSERT|UPDATE|DELETE|^BEGIN$|^COMMIT$/i.test(call.sql)), false);
});

test('preflight refuses populated public tables when the migration ledger is absent', async () => {
  const mock = makePool({ ledgerExists: false, applicationTables: ['clients', 'client_projects'] });
  const plan = await buildMigrationPreflight({ pool: mock.pool });
  assert.equal(plan.canRunMigrations, false);
  assert.ok(plan.blockers.some(item => item.includes('ledger is missing while public application tables already exist')));
  assert.equal(mock.calls.filter(call => call.sql).every(call => /^\s*SELECT\b/i.test(call.sql)), true);
  assert.equal(mock.calls.filter(call => call.released).length, 1);
});

test('migration runner refuses populated public tables before creating the migration ledger', async () => {
  const mock = makePool({ ledgerExists: false, applicationTables: ['clients', 'client_projects'] });
  const runner = createMigrationRunner({
    pool: mock.pool,
    migrationsDir: os.tmpdir(),
    approvedMigrationFiles: [],
    approvedMigrationChecksums: {},
    logger: { log() {}, warn() {}, error() {} }
  });
  await assert.rejects(runner.run(), /migration ledger is missing while public tables already exist/);
  assert.equal(mock.calls.some(call => /CREATE TABLE schema_migrations/i.test(call.sql)), false);
  assert.equal(mock.calls.some(call => call.sql === 'BEGIN'), false);
  assert.equal(mock.calls.filter(call => call.released).length, 1);
});

test('preflight blocks when the checksum column is missing and releases the client', async () => {
  const mock = makePool({ checksumColumnExists: false });
  const plan = await buildMigrationPreflight({ pool: mock.pool });
  assert.equal(plan.mode, 'preflight_only');
  assert.equal(plan.readOnly, true);
  assert.equal(plan.canRunMigrations, false);
  assert.equal(plan.hasPendingMigrations, false);
  assert.equal(plan.isFullyMigrated, false);
  assert.deepEqual(plan.blockers, ['schema_migrations.checksum column is missing']);
  assert.equal(mock.calls.filter(call => call.released).length, 1);
  assert.equal(mock.calls.some(call => /pg_try_advisory_lock|CREATE|ALTER|INSERT|UPDATE|DELETE|^BEGIN$|^COMMIT$/i.test(call.sql)), false);
});

test('preflight blocks on missing approved migration files without issuing database writes', async (t) => {
  const fixture = createFixture(t);
  const mock = makePool();
  const planPromise = buildMigrationPreflight({
    pool: mock.pool,
    migrationsDir: fixture.directory,
    approvedMigrationFiles: [fixture.filename, '002_missing.sql'],
    approvedMigrationChecksums: {
      [fixture.filename]: getMigrationChecksum(fixture.sql),
      '002_missing.sql': 'a'.repeat(64)
    }
  });
  await assert.rejects(planPromise, /Migration inventory mismatch.*Missing approved files: 002_missing.sql/);
  assert.equal(mock.calls.filter(call => call.released).length, 1);
  assert.equal(mock.calls.some(call => /pg_try_advisory_lock|CREATE|ALTER|INSERT|UPDATE|DELETE|^BEGIN$|^COMMIT$/i.test(call.sql)), false);
});

test('preflight blocks on unexpected migration SQL files without issuing database writes', async (t) => {
  const fixture = createFixture(t);
  fs.writeFileSync(path.join(fixture.directory, '002_unreviewed.sql'), 'BEGIN; SELECT 2; COMMIT;');
  const mock = makePool();
  await assert.rejects(buildMigrationPreflight({
    pool: mock.pool,
    migrationsDir: fixture.directory,
    approvedMigrationFiles: [fixture.filename],
    approvedMigrationChecksums: { [fixture.filename]: getMigrationChecksum(fixture.sql) }
  }), /Migration inventory mismatch.*unexpected SQL files: 002_unreviewed.sql/);
  assert.equal(mock.calls.filter(call => call.released).length, 1);
  assert.equal(mock.calls.some(call => /pg_try_advisory_lock|CREATE|ALTER|INSERT|UPDATE|DELETE|^BEGIN$|^COMMIT$/i.test(call.sql)), false);
});

test('preflight-only reads migration inventory and ledger without locks or writes', async (t) => {
  const fixture = createFixture(t);
  const mock = makePool({ initialLedger: {
    '001_test_foundation': getMigrationChecksum(fixture.sql),
    '000_staging_bootstrap': null,
    '008_customer_bot_transport_mode': null,
    '009_customer_inbox_lease_owner': null,
    '010_customer_webhook_processor': null,
    '20261122_cloudflare_customer_queue_outbox': null,
    '20261123_cancel_non_cloudflare_outbox': null
  } });
  const plan = await buildMigrationPreflight({
    pool: mock.pool,
    migrationsDir: fixture.directory,
    approvedMigrationFiles: [fixture.filename],
    approvedMigrationChecksums: { [fixture.filename]: getMigrationChecksum(fixture.sql) }
  });
  assert.equal(plan.mode, 'preflight_only');
  assert.equal(plan.readOnly, true);
  assert.equal(plan.canRunMigrations, true);
  assert.equal(plan.hasPendingMigrations, false);
  assert.equal(plan.isFullyMigrated, true);
  assert.deepEqual(plan.verified, ['001_test_foundation']);
  assert.deepEqual(plan.pending, []);
  assert.equal(mock.calls.some(call => /pg_try_advisory_lock|CREATE TABLE|ALTER TABLE|^BEGIN$|^COMMIT$|^INSERT|^UPDATE|^DELETE/i.test(call.sql)), false);
  assert.equal(mock.calls.filter(call => call.sql).every(call => /^\s*SELECT\b/i.test(call.sql)), true);
});

test('preflight reports unapplied migrations as pending and never applies them', async (t) => {
  const fixture = createFixture(t);
  const mock = makePool({ initialLedger: {
      '000_staging_bootstrap': null,
      '008_customer_bot_transport_mode': null,
      '009_customer_inbox_lease_owner': null,
      '010_customer_webhook_processor': null,
      '20261122_cloudflare_customer_queue_outbox': null,
      '20261123_cancel_non_cloudflare_outbox': null
    } });
  const plan = await buildMigrationPreflight({
    pool: mock.pool,
    migrationsDir: fixture.directory,
    approvedMigrationFiles: [fixture.filename],
    approvedMigrationChecksums: { [fixture.filename]: getMigrationChecksum(fixture.sql) }
  });
  assert.equal(plan.canRunMigrations, true);
  assert.equal(plan.hasPendingMigrations, true);
  assert.equal(plan.isFullyMigrated, false);
  assert.deepEqual(plan.pending.map(item => item.version), ['001_test_foundation']);
  assert.deepEqual([...mock.applied.keys()].sort(), [
    '000_staging_bootstrap',
    '008_customer_bot_transport_mode',
    '009_customer_inbox_lease_owner',
    '010_customer_webhook_processor',
    '20261122_cloudflare_customer_queue_outbox',
    '20261123_cancel_non_cloudflare_outbox'
  ].sort());
  assert.equal(mock.applied.has('001_test_foundation'), false);
  assert.equal(mock.calls.some(call => /pg_try_advisory_lock|CREATE TABLE|ALTER TABLE|^BEGIN$|^COMMIT$|^INSERT|^UPDATE|^DELETE/i.test(call.sql)), false);
});


test('preflight refuses the core bootstrap when populated application tables exist', async (t) => {
  const fixture = createFixture(t, '000_neural_factory_core_schema.sql', 'BEGIN; CREATE TABLE unsafe_bootstrap_probe(id INT); COMMIT;');
  const legacy = {
    '000_staging_bootstrap': null,
    '008_customer_bot_transport_mode': null,
    '009_customer_inbox_lease_owner': null,
    '010_customer_webhook_processor': null,
    '20261122_cloudflare_customer_queue_outbox': null,
    '20261123_cancel_non_cloudflare_outbox': null
  };
  const mock = makePool({ initialLedger: legacy, applicationTables: ['clients', 'client_projects'] });
  const plan = await buildMigrationPreflight({
    pool: mock.pool,
    migrationsDir: fixture.directory,
    approvedMigrationFiles: [fixture.filename],
    approvedMigrationChecksums: { [fixture.filename]: getMigrationChecksum(fixture.sql) }
  });
  assert.equal(plan.canRunMigrations, false);
  assert.equal(plan.isFullyMigrated, false);
  assert.ok(plan.blockers.some(item => item.includes('public application tables already exist')));
  assert.equal(mock.applied.has('000_neural_factory_core_schema'), false);
  assert.equal(mock.calls.filter(call => call.sql).every(call => /^\s*SELECT\b/i.test(call.sql)), true);
  assert.equal(mock.calls.filter(call => call.released).length, 1);
});

test('migration runner refuses core bootstrap on a populated schema before BEGIN or DDL', async (t) => {
  const fixture = createFixture(t, '000_neural_factory_core_schema.sql', 'BEGIN; CREATE TABLE unsafe_bootstrap_probe(id INT); COMMIT;');
  const legacy = {
    '000_staging_bootstrap': null,
    '008_customer_bot_transport_mode': null,
    '009_customer_inbox_lease_owner': null,
    '010_customer_webhook_processor': null,
    '20261122_cloudflare_customer_queue_outbox': null,
    '20261123_cancel_non_cloudflare_outbox': null
  };
  const mock = makePool({ initialLedger: legacy, applicationTables: ['clients', 'client_projects'] });
  const runner = createMigrationRunner({
    pool: mock.pool,
    migrationsDir: fixture.directory,
    approvedMigrationFiles: [fixture.filename],
    approvedMigrationChecksums: { [fixture.filename]: getMigrationChecksum(fixture.sql) },
    logger: { log() {}, warn() {}, error() {} }
  });
  await assert.rejects(runner.run(), /Core bootstrap refused: public application tables already exist/);
  assert.equal(mock.applied.has('000_neural_factory_core_schema'), false);
  assert.equal(mock.calls.some(call => call.sql === 'BEGIN'), false);
  assert.equal(mock.calls.some(call => /CREATE|ALTER|UPDATE|INSERT|DELETE|DROP|TRUNCATE/i.test(call.sql)), false);
  assert.equal(mock.calls.filter(call => call.released).length, 1);
});

test('core bootstrap SQL checks populated public schema before its first DDL statement', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '000_neural_factory_core_schema.sql'), 'utf8');
  const guard = sql.indexOf('fresh_database_guard');
  const firstDdl = sql.search(/\b(?:CREATE|ALTER|UPDATE|INSERT|DELETE)\s+(?:TABLE|INDEX|OR|INTO|SET)/i);
  assert.ok(guard >= 0);
  assert.ok(firstDdl > guard);
  assert.match(sql.slice(guard, firstDdl), /tablename <> 'schema_migrations'/);
  assert.match(sql.slice(guard, firstDdl), /RAISE EXCEPTION/);
});

test('preflight blocks unknown ledger versions and preserves historical rows without replay', async (t) => {
  const fixture = createFixture(t);
  const mock = makePool({
    initialLedger: {
      '001_test_foundation': getMigrationChecksum(fixture.sql),
      '000_staging_bootstrap': null,
      '008_customer_bot_transport_mode': null,
      '009_customer_inbox_lease_owner': null,
      '010_customer_webhook_processor': null,
      '20261122_cloudflare_customer_queue_outbox': null,
      '20261123_cancel_non_cloudflare_outbox': null,
      'unknown_legacy_version': 'a'.repeat(64)
    }
  });
  const plan = await buildMigrationPreflight({
    pool: mock.pool,
    migrationsDir: fixture.directory,
    approvedMigrationFiles: [fixture.filename],
    approvedMigrationChecksums: { [fixture.filename]: getMigrationChecksum(fixture.sql) }
  });
  assert.equal(plan.canRunMigrations, false);
  assert.equal(plan.hasPendingMigrations, false);
  assert.equal(plan.isFullyMigrated, false);
  assert.ok(plan.blockers.some(item => item.includes('unrecognized ledger version')));
  assert.equal(plan.preservedLegacy.length, 6);
  assert.equal(mock.calls.some(call => /pg_try_advisory_lock|CREATE TABLE|ALTER TABLE|^BEGIN$|^COMMIT$|^INSERT|^UPDATE|^DELETE/i.test(call.sql)), false);
});
