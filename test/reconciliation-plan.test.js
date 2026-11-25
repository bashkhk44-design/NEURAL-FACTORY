'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  LEGACY_MIGRATION_EVIDENCE,
  buildReconciliationPlan
} = require('../migrations/reconciliation-plan');

const checksum = 'a'.repeat(64);
const manifest = {
  '001_foundation_database': checksum,
  '002_distributed_bot_worker_indexes': 'b'.repeat(64)
};

test('planner marks exact approved checksums as current without proposing writes', () => {
  const plan = buildReconciliationPlan({
    ledgerRows: [{ version: '001_foundation_database', checksum }],
    approvedChecksums: manifest
  });

  assert.equal(plan.mode, 'read_only_plan');
  assert.equal(plan.canRunMigrationRunner, false);
  assert.equal(plan.entries[0].status, 'verified_current');
  assert.equal(plan.entries[0].action, 'keep');
});

test('planner requires both a missing checksum and schema evidence before proposing adoption', () => {
  const plan = buildReconciliationPlan({
    ledgerRows: [{ version: '001_foundation_database', checksum: null }],
    approvedChecksums: manifest,
    verifiedSchemaVersions: ['001_foundation_database']
  });

  assert.equal(plan.entries[0].status, 'eligible_for_reviewed_adoption');
  assert.equal(plan.entries[0].action, 'manual_approval_required');
  assert.equal(plan.entries[0].proposedChecksum, checksum);
  assert.equal(plan.canRunMigrationRunner, false);
});

test('planner blocks checksum adoption when schema evidence is absent', () => {
  const plan = buildReconciliationPlan({
    ledgerRows: [{ version: '001_foundation_database', checksum: null }],
    approvedChecksums: manifest
  });

  assert.equal(plan.entries[0].status, 'blocked_missing_schema_evidence');
  assert.equal(plan.blockingVersions[0], '001_foundation_database');
});

test('planner detects recorded checksum conflicts and stops', () => {
  const plan = buildReconciliationPlan({
    ledgerRows: [{ version: '001_foundation_database', checksum: 'c'.repeat(64) }],
    approvedChecksums: manifest
  });

  assert.equal(plan.entries[0].status, 'conflict_checksum_mismatch');
  assert.equal(plan.entries[0].action, 'stop_and_investigate');
});

test('recovered legacy migrations are preserved and never replayed', () => {
  const plan = buildReconciliationPlan({
    ledgerRows: [
      { version: '000_staging_bootstrap', checksum: null },
      { version: '008_customer_bot_transport_mode', checksum: null },
      { version: '009_customer_inbox_lease_owner', checksum: null },
      { version: '010_customer_webhook_processor', checksum: null },
      { version: '20261122_cloudflare_customer_queue_outbox', checksum: null },
      { version: '20261123_cancel_non_cloudflare_outbox', checksum: null }
    ],
    approvedChecksums: manifest
  });

  assert.equal(plan.entries.length, 6);
  for (const entry of plan.entries.slice(0, 5)) {
    assert.equal(entry.status, 'legacy_schema_verified_source_recovered');
    assert.equal(entry.action, 'preserve_row_no_replay');
  }
  assert.equal(plan.entries[5].status, 'legacy_partially_verified');
  assert.equal(plan.blockingCount, 6);
  assert.equal(plan.canRunMigrationRunner, false);
});

test('legacy rows remain blocked until the migration runner consumes a reviewed plan', () => {
  const plan = buildReconciliationPlan({
    ledgerRows: [{ version: '008_customer_bot_transport_mode', checksum: null }],
    approvedChecksums: manifest
  });

  assert.equal(plan.entries[0].status, 'legacy_schema_verified_source_recovered');
  assert.equal(plan.entries[0].action, 'preserve_row_no_replay');
  assert.deepEqual(plan.blockingVersions, ['008_customer_bot_transport_mode']);
});

test('unexpected checksum values on a legacy row remain unverified blockers', () => {
  const plan = buildReconciliationPlan({
    ledgerRows: [{ version: '008_customer_bot_transport_mode', checksum: 'e'.repeat(64) }],
    approvedChecksums: manifest
  });

  assert.equal(plan.entries[0].status, 'legacy_checksum_unverified');
  assert.deepEqual(plan.blockingVersions, ['008_customer_bot_transport_mode']);
});


test('all ten reviewed checksum-less manifest versions require explicit manual adoption', () => {
  const versions = [
    '001_foundation_database',
    '002_distributed_bot_worker_indexes',
    '003_bot_runtime_commands',
    '004_manager_command_recovery',
    '005_worker_health_heartbeats',
    '006_auto_remediation_audit',
    '007_platform_bot_inbox',
    '20261118_bot_runtime_status',
    '20261119_bot_inbound_update_lease_owner',
    '20261119_bot_update_transport'
  ];
  const approvedChecksums = Object.fromEntries(versions.map((version, index) => [
    version,
    String(index + 1).padStart(64, '0')
  ]));
  const plan = buildReconciliationPlan({
    ledgerRows: versions.map(version => ({ version, checksum: null })),
    approvedChecksums,
    verifiedSchemaVersions: versions
  });

  assert.equal(plan.entries.length, 10);
  assert.ok(plan.entries.every(entry => entry.status === 'eligible_for_reviewed_adoption'));
  assert.ok(plan.entries.every(entry => entry.action === 'manual_approval_required'));
  assert.equal(plan.blockingCount, 10);
  assert.equal(plan.canRunMigrationRunner, false);
});

test('partially evidenced legacy migration remains a blocker', () => {
  const plan = buildReconciliationPlan({
    ledgerRows: [{ version: '20261123_cancel_non_cloudflare_outbox', checksum: null }],
    approvedChecksums: manifest
  });

  assert.equal(plan.entries[0].status, 'legacy_partially_verified');
  assert.equal(plan.entries[0].action, 'preserve_row_and_complete_review');
  assert.deepEqual(plan.blockingVersions, ['20261123_cancel_non_cloudflare_outbox']);
});

test('unknown ledger versions are conflicts, not silently ignored', () => {
  const plan = buildReconciliationPlan({
    ledgerRows: [{ version: 'unknown_old_migration', checksum: 'd'.repeat(64) }],
    approvedChecksums: manifest
  });

  assert.equal(plan.entries[0].status, 'conflict_unrecognized_ledger_entry');
  assert.equal(plan.blockingCount, 1);
});

test('duplicate and malformed ledger rows are rejected', () => {
  assert.throws(() => buildReconciliationPlan({
    ledgerRows: [
      { version: '001_foundation_database', checksum },
      { version: '001_foundation_database', checksum }
    ],
    approvedChecksums: manifest
  }), /Duplicate ledger version/);

  assert.throws(() => buildReconciliationPlan({
    ledgerRows: [{ version: '', checksum: null }],
    approvedChecksums: manifest
  }), /non-empty version/);
});

test('invalid approved checksum is rejected instead of copied into a plan', () => {
  assert.throws(() => buildReconciliationPlan({
    ledgerRows: [{ version: '001_foundation_database', checksum: null }],
    approvedChecksums: { '001_foundation_database': 'not-a-checksum' },
    verifiedSchemaVersions: ['001_foundation_database']
  }), /Invalid approved checksum/);
});

test('historical source evidence remains pinned to recovered Git blobs', () => {
  assert.equal(
    LEGACY_MIGRATION_EVIDENCE['008_customer_bot_transport_mode'].sourceBlob,
    '299aa2a439eef487c2dac4e5ca99b5085a9877b3'
  );
  assert.equal(
    LEGACY_MIGRATION_EVIDENCE['20261123_cancel_non_cloudflare_outbox'].disposition,
    'partially_applied'
  );
});
