'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const {
  ARTIFACT,
  EXPECTED_MANIFEST_VERSIONS,
  HELD_PARTIAL_VERSION,
  PRESERVED_LEGACY_VERSIONS,
  reconcileLedger
} = require('../migrations/reconcile-ledger');

const connectionString = process.env.RECONCILIATION_TEST_DATABASE_URL;

test('reconciliation adopts only reviewed checksums on a disposable PostgreSQL database', {
  skip: !connectionString
}, async (t) => {
  const pool = new Pool({ connectionString, ssl: false, max: 2 });
  t.after(async () => {
    try { await pool.query('DROP TABLE IF EXISTS public.schema_migrations'); }
    finally { await pool.end(); }
  });

  await pool.query(
    'CREATE TABLE public.schema_migrations (' +
    'version TEXT PRIMARY KEY, description TEXT NOT NULL, ' +
    'applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())'
  );

  const allVersions = [
    ...EXPECTED_MANIFEST_VERSIONS,
    ...PRESERVED_LEGACY_VERSIONS,
    HELD_PARTIAL_VERSION
  ];
  for (const version of allVersions) {
    await pool.query(
      'INSERT INTO public.schema_migrations(version, description) VALUES ($1, $2)',
      [version, 'disposable legacy fixture']
    );
  }

  // The normal migration runner uses a session advisory lock. The
  // reconciler must conflict with that same lock before inspecting or changing
  // the ledger, even when it uses a transaction-scoped advisory lock.
  const runnerLockClient = await pool.connect();
  try {
    await runnerLockClient.query('SELECT pg_advisory_lock(20261117, 1)');
    await assert.rejects(
      reconcileLedger({ pool }),
      /Another migration reconciliation is already active/
    );
  } finally {
    await runnerLockClient.query('SELECT pg_advisory_unlock(20261117, 1)');
    runnerLockClient.release();
  }

  const plan = await reconcileLedger({ pool });
  assert.equal(plan.mode, 'read_only_plan');
  assert.equal(plan.checksumAdoptions.length, 10);
  const before = await pool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='schema_migrations' AND column_name='checksum'"
  );
  assert.equal(before.rowCount, 0);

  const approvedArtifact = {
    ...ARTIFACT,
    approval: {
      status: 'approved',
      approvedBy: 'disposable-ci-review',
      approvedAt: '2026-11-25T00:00:00.000Z',
      reference: 'disposable-ci-only'
    }
  };
  const applied = await reconcileLedger({
    pool,
    artifact: approvedArtifact,
    apply: true,
    approvalReference: 'disposable-ci-only'
  });
  assert.equal(applied.mode, 'applied');
  assert.equal(applied.checksumAdoptions.length, 10);
  assert.equal(applied.migrationRunnerBlocked, true);

  const rows = await pool.query(
    'SELECT version, checksum FROM public.schema_migrations ORDER BY version'
  );
  assert.equal(rows.rowCount, 16);
  const byVersion = new Map(rows.rows.map(row => [row.version, row.checksum]));
  for (const entry of ARTIFACT.checksumAdoptions) {
    assert.equal(byVersion.get(entry.version), entry.checksum);
  }
  for (const version of [...PRESERVED_LEGACY_VERSIONS, HELD_PARTIAL_VERSION]) {
    assert.equal(byVersion.get(version), null);
  }

  const second = await reconcileLedger({
    pool,
    artifact: approvedArtifact,
    apply: true,
    approvalReference: 'disposable-ci-only'
  });
  assert.deepEqual(second.checksumAdoptions, []);

  const tables = await pool.query(
    "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename"
  );
  assert.deepEqual(tables.rows.map(row => row.tablename), ['schema_migrations']);
});
