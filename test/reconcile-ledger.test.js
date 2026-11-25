'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ARTIFACT,
  EXPECTED_MANIFEST_VERSIONS,
  HELD_PARTIAL_VERSION,
  PRESERVED_LEGACY_VERSIONS,
  reconcileLedger,
  validateArtifact
} = require('../migrations/reconcile-ledger');
const { APPROVED_MIGRATION_CHECKSUMS } = require('../migrations/runner');

function makePool({ checksumColumn = false, rows = null, locked = true } = {}) {
  const initial = rows || [
    ...EXPECTED_MANIFEST_VERSIONS.map(version => ({ version, checksum: null })),
    ...PRESERVED_LEGACY_VERSIONS.map(version => ({ version, checksum: null })),
    { version: HELD_PARTIAL_VERSION, checksum: null }
  ];
  const state = new Map(initial.map(row => [row.version, row.checksum]));
  let hasChecksumColumn = checksumColumn;
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked }], rowCount: 1 };
      if (sql.includes('to_regclass')) return { rows: [{ table_name: 'schema_migrations' }], rowCount: 1 };
      if (sql.includes('information_schema.columns')) return { rows: hasChecksumColumn ? [{ '?column?': 1 }] : [], rowCount: hasChecksumColumn ? 1 : 0 };
      if (sql.startsWith('ALTER TABLE schema_migrations ADD COLUMN checksum TEXT')) { hasChecksumColumn = true; return { rows: [], rowCount: 0 }; }
      if (sql.includes('SELECT version, NULL::text AS checksum')) {
        return { rows: [...state].map(([version, checksum]) => ({ version, checksum })), rowCount: state.size };
      }
      if (sql.includes('SELECT version, checksum FROM schema_migrations')) {
        return { rows: [...state].map(([version, checksum]) => ({ version, checksum })), rowCount: state.size };
      }
      if (sql.startsWith('UPDATE schema_migrations SET checksum')) {
        if (state.has(params[0]) && state.get(params[0]) === null) {
          state.set(params[0], params[1]);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() { calls.push({ released: true }); }
  };
  return { pool: { async connect() { return client; } }, state, calls };
}

test('artifact pins the exact ten current manifest checksums and preserves six historical dispositions', () => {
  assert.equal(validateArtifact(ARTIFACT), true);
  for (const entry of ARTIFACT.checksumAdoptions) {
    assert.equal(entry.checksum, APPROVED_MIGRATION_CHECKSUMS[entry.version + '.sql']);
  }
  assert.equal(ARTIFACT.preservedLegacyVersions.length, 5);
  assert.equal(ARTIFACT.heldPartialVersion, HELD_PARTIAL_VERSION);
});

test('artifact rejects changed checksums and unknown legacy versions', () => {
  const badChecksum = structuredClone(ARTIFACT);
  badChecksum.checksumAdoptions[0].checksum = '0'.repeat(64);
  assert.throws(() => validateArtifact(badChecksum), /does not match the approved migration manifest/);

  const badLegacy = structuredClone(ARTIFACT);
  badLegacy.preservedLegacyVersions[0] = 'unknown_legacy';
  assert.throws(() => validateArtifact(badLegacy), /exact five recovered legacy versions/);
});

test('dry-run plans ten checksum adoptions and never issues DDL, UPDATE, or migration SQL', async () => {
  const mock = makePool();
  const result = await reconcileLedger({ pool: mock.pool });
  assert.equal(result.mode, 'read_only_plan');
  assert.equal(result.checksumAdoptions.length, 10);
  assert.equal(result.migrationRunnerBlocked, true);
  assert.equal(result.heldPartialVersion, HELD_PARTIAL_VERSION);
  assert.equal(mock.calls.some(call => typeof call.sql === 'string' && /ALTER TABLE|UPDATE schema_migrations|INSERT INTO schema_migrations/i.test(call.sql)), false);
  assert.equal(mock.calls.some(call => typeof call.sql === 'string' && /CREATE TABLE|DROP TABLE|DELETE FROM/i.test(call.sql)), false);
});

test('apply is rejected unless artifact approval and explicit reference are both present', async () => {
  const mock = makePool();
  await assert.rejects(
    reconcileLedger({ pool: mock.pool, apply: true, approvalReference: 'not-approved' }),
    /owner-approved artifact/
  );
  assert.equal(mock.calls.length, 0);
});

test('approved apply adds checksum metadata and updates only the ten manifest rows', async () => {
  const mock = makePool();
  const approved = {
    ...ARTIFACT,
    approval: {
      status: 'approved',
      approvedBy: 'owner-review',
      approvedAt: '2026-11-25T12:00:00.000Z',
      reference: 'owner-approval-2026-11-25'
    }
  };
  const result = await reconcileLedger({
    pool: mock.pool,
    artifact: approved,
    apply: true,
    approvalReference: 'owner-approval-2026-11-25'
  });
  assert.equal(result.mode, 'applied');
  assert.equal(result.checksumAdoptions.length, 10);
  for (const entry of approved.checksumAdoptions) {
    assert.equal(mock.state.get(entry.version), entry.checksum);
  }
  for (const version of [...PRESERVED_LEGACY_VERSIONS, HELD_PARTIAL_VERSION]) {
    assert.equal(mock.state.get(version), null);
  }
  assert.equal(mock.calls.filter(call => typeof call.sql === 'string' && call.sql.startsWith('UPDATE schema_migrations SET checksum')).length, 10);
  assert.equal(mock.calls.some(call => typeof call.sql === 'string' && /INSERT INTO schema_migrations|DELETE FROM schema_migrations/i.test(call.sql)), false);
  assert.equal(mock.calls.some(call => typeof call.sql === 'string' && call.sql.includes('ALTER TABLE schema_migrations ADD COLUMN checksum TEXT')), true);
});

test('unexpected ledger rows abort without applying checksum updates', async () => {
  const mock = makePool();
  mock.state.set('unexpected_migration', 'f'.repeat(64));
  await assert.rejects(reconcileLedger({ pool: mock.pool }), /Unexpected migration ledger row/);
  assert.equal(mock.calls.some(call => typeof call.sql === 'string' && call.sql.startsWith('UPDATE schema_migrations SET checksum')), false);
});

test('missing expected ledger rows abort reconciliation', async () => {
  const mock = makePool();
  mock.state.delete(HELD_PARTIAL_VERSION);
  await assert.rejects(reconcileLedger({ pool: mock.pool }), /Expected Staging ledger rows are missing/);
  assert.equal(mock.calls.some(call => typeof call.sql === 'string' && call.sql.startsWith('UPDATE schema_migrations SET checksum')), false);
});

test('checksum mismatch aborts reconciliation before writes', async () => {
  const mock = makePool();
  mock.state.set(EXPECTED_MANIFEST_VERSIONS[0], 'f'.repeat(64));
  await assert.rejects(reconcileLedger({ pool: mock.pool }), /Recorded checksum conflicts/);
  assert.equal(mock.calls.some(call => typeof call.sql === 'string' && call.sql.startsWith('UPDATE schema_migrations SET checksum')), false);
});

test('historical checksums are never overwritten and the partial migration stays held', async () => {
  const mock = makePool();
  const rows = [
    ...EXPECTED_MANIFEST_VERSIONS.map(version => ({ version, checksum: null })),
    ...PRESERVED_LEGACY_VERSIONS.map(version => ({ version, checksum: 'a'.repeat(64) })),
    { version: HELD_PARTIAL_VERSION, checksum: null }
  ];
  const state = makePool({ rows });
  await assert.rejects(reconcileLedger({ pool: state.pool }), /Historical row has an unexpected checksum/);
  assert.equal(state.calls.some(call => typeof call.sql === 'string' && call.sql.startsWith('UPDATE schema_migrations SET checksum')), false);
});


test('reconciliation is idempotent after the ten reviewed checksums have been adopted', async () => {
  const mock = makePool();
  const approved = {
    ...ARTIFACT,
    approval: {
      status: 'approved',
      approvedBy: 'owner-review',
      approvedAt: '2026-11-25T12:00:00.000Z',
      reference: 'owner-approval-idempotency'
    }
  };
  const first = await reconcileLedger({
    pool: mock.pool,
    artifact: approved,
    apply: true,
    approvalReference: 'owner-approval-idempotency'
  });
  const second = await reconcileLedger({
    pool: mock.pool,
    artifact: approved,
    apply: true,
    approvalReference: 'owner-approval-idempotency'
  });
  assert.equal(first.checksumAdoptions.length, 10);
  assert.deepEqual(second.checksumAdoptions, []);
  assert.equal(mock.calls.filter(call => typeof call.sql === 'string' && call.sql.startsWith('UPDATE schema_migrations SET checksum')).length, 10);
  assert.equal(mock.calls.filter(call => typeof call.sql === 'string' && call.sql.startsWith('ALTER TABLE schema_migrations ADD COLUMN checksum TEXT')).length, 1);
});
