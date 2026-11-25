'use strict';

require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');
const {
  APPROVED_MIGRATION_CHECKSUMS,
  validateMigrationTargets
} = require('./runner');

const ARTIFACT_PATH = path.join(__dirname, 'reconciliation-artifact.json');
const ARTIFACT = Object.freeze(JSON.parse(fs.readFileSync(ARTIFACT_PATH, 'utf8')));
const EXPECTED_MANIFEST_VERSIONS = Object.freeze([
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
]);
const PRESERVED_LEGACY_VERSIONS = Object.freeze([
  '000_staging_bootstrap',
  '008_customer_bot_transport_mode',
  '009_customer_inbox_lease_owner',
  '010_customer_webhook_processor',
  '20261122_cloudflare_customer_queue_outbox'
]);
const HELD_PARTIAL_VERSION = '20261123_cancel_non_cloudflare_outbox';
// Share the migration runner's advisory lock so reconciliation and normal
// migration execution cannot overlap.
const LOCK_KEY_1 = 20261117;
const LOCK_KEY_2 = 1;

function validateArtifact(artifact = ARTIFACT) {
  if (!artifact || artifact.schemaVersion !== 1 || artifact.operation !== 'adopt-reviewed-checksums') {
    throw new Error('Unsupported migration reconciliation artifact');
  }
  if (artifact.stagingTarget?.neonProject !== 'BOSS-BOT-PLATFORM-STAGING' ||
      artifact.stagingTarget?.branch !== 'staging' ||
      artifact.stagingTarget?.branchId !== 'br-royal-credit-be4ws4za' ||
      artifact.stagingTarget?.database !== 'neondb') {
    throw new Error('Reconciliation artifact is not pinned to the reviewed Neon Staging target');
  }
  if (!artifact.approval || !['pending', 'approved'].includes(artifact.approval.status)) {
    throw new Error('Reconciliation artifact approval state is invalid');
  }
  const checksumEntries = artifact.checksumAdoptions;
  if (!Array.isArray(checksumEntries)) throw new Error('Artifact checksumAdoptions must be an array');
  const actualVersions = checksumEntries.map(entry => entry && entry.version);
  if (actualVersions.length !== EXPECTED_MANIFEST_VERSIONS.length ||
      new Set(actualVersions).size !== actualVersions.length ||
      EXPECTED_MANIFEST_VERSIONS.some(version => !actualVersions.includes(version))) {
    throw new Error('Artifact must contain the exact ten reviewed checksum-adoption versions');
  }
  for (const entry of checksumEntries) {
    const filename = entry.version + '.sql';
    const expected = APPROVED_MIGRATION_CHECKSUMS[filename];
    if (typeof entry.checksum !== 'string' || entry.checksum !== expected) {
      throw new Error('Artifact checksum does not match the approved migration manifest: ' + entry.version);
    }
    if (entry.evidenceStatus !== 'schema_verified') {
      throw new Error('Schema evidence is not verified for ' + entry.version);
    }
  }
  const preserved = artifact.preservedLegacyVersions;
  if (!Array.isArray(preserved) || preserved.length !== PRESERVED_LEGACY_VERSIONS.length ||
      new Set(preserved).size !== preserved.length ||
      PRESERVED_LEGACY_VERSIONS.some(version => !preserved.includes(version))) {
    throw new Error('Artifact must preserve the exact five recovered legacy versions');
  }
  if (artifact.heldPartialVersion !== HELD_PARTIAL_VERSION) {
    throw new Error('Artifact must retain the known partially-applied migration as a blocker');
  }
  if (artifact.legacyDisposition !== 'preserve_without_replay') {
    throw new Error('Legacy migrations must be preserved without replay');
  }
  return true;
}

function assertApplyApproval(artifact, approvalReference) {
  if (artifact.approval.status !== 'approved' ||
      typeof artifact.approval.approvedBy !== 'string' || !artifact.approval.approvedBy.trim() ||
      typeof artifact.approval.approvedAt !== 'string' ||
      Number.isNaN(Date.parse(artifact.approval.approvedAt)) ||
      typeof artifact.approval.reference !== 'string' ||
      !artifact.approval.reference.trim() ||
      approvalReference !== artifact.approval.reference) {
    throw new Error('Apply requires an owner-approved artifact and matching explicit approval reference');
  }
}

async function reconcileLedger({ pool, artifact = ARTIFACT, apply = false, approvalReference } = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new TypeError('A PostgreSQL pool is required');
  validateArtifact(artifact);
  if (apply) assertApplyApproval(artifact, approvalReference);

  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query(apply ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    transactionOpen = true;
    const lock = await client.query(
      'SELECT pg_try_advisory_xact_lock($1, $2) AS locked',
      [LOCK_KEY_1, LOCK_KEY_2]
    );
    if (lock.rows[0]?.locked !== true) throw new Error('Another migration reconciliation is already active');

    const ledgerTable = await client.query("SELECT to_regclass('public.schema_migrations') AS table_name");
    if (!ledgerTable.rows[0]?.table_name) throw new Error('schema_migrations does not exist; this is not the expected legacy Staging ledger');

    const column = await client.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'schema_migrations' AND column_name = 'checksum'"
    );
    const hasChecksum = column.rowCount === 1;
    const ledger = await client.query(hasChecksum
      ? 'SELECT version, checksum FROM schema_migrations ORDER BY version'
      : 'SELECT version, NULL::text AS checksum FROM schema_migrations ORDER BY version');

    const expected = new Set([
      ...EXPECTED_MANIFEST_VERSIONS,
      ...PRESERVED_LEGACY_VERSIONS,
      HELD_PARTIAL_VERSION
    ]);
    const seen = new Set();
    for (const row of ledger.rows) {
      if (!row || typeof row.version !== 'string' || !row.version.trim()) {
        throw new Error('Migration ledger contains a malformed version row');
      }
      if (seen.has(row.version)) throw new Error('Migration ledger contains a duplicate version: ' + row.version);
      seen.add(row.version);
      if (!expected.has(row.version)) throw new Error('Unexpected migration ledger row blocks reconciliation: ' + row.version);
    }
    const missing = [...expected].filter(version => !seen.has(version));
    if (missing.length) throw new Error('Expected Staging ledger rows are missing: ' + missing.join(', '));

    const rowByVersion = new Map(ledger.rows.map(row => [row.version, row]));
    const checksumMap = new Map(artifact.checksumAdoptions.map(entry => [entry.version, entry.checksum]));
    for (const version of EXPECTED_MANIFEST_VERSIONS) {
      const recorded = rowByVersion.get(version).checksum;
      const reviewed = checksumMap.get(version);
      if (recorded != null && recorded !== reviewed) {
        throw new Error('Recorded checksum conflicts with reviewed source for ' + version);
      }
    }
    for (const version of [...PRESERVED_LEGACY_VERSIONS, HELD_PARTIAL_VERSION]) {
      if (rowByVersion.get(version).checksum != null) {
        throw new Error('Historical row has an unexpected checksum and requires separate review: ' + version);
      }
    }

    const adopted = [];
    if (apply) {
      if (!hasChecksum) await client.query('ALTER TABLE schema_migrations ADD COLUMN checksum TEXT');
      for (const version of EXPECTED_MANIFEST_VERSIONS) {
        if (rowByVersion.get(version).checksum === checksumMap.get(version)) continue;
        const update = await client.query(
          'UPDATE schema_migrations SET checksum = $2 WHERE version = $1 AND checksum IS NULL',
          [version, checksumMap.get(version)]
        );
        if (update.rowCount !== 1) throw new Error('Checksum adoption did not update exactly one row: ' + version);
        adopted.push(version);
      }
    } else {
      for (const version of EXPECTED_MANIFEST_VERSIONS) {
        if (rowByVersion.get(version).checksum == null) adopted.push(version);
      }
    }

    if (apply) await client.query('COMMIT');
    else await client.query('COMMIT');
    transactionOpen = false;
    return Object.freeze({
      mode: apply ? 'applied' : 'read_only_plan',
      checksumColumnPresent: hasChecksum || apply,
      checksumAdoptions: adopted,
      preservedLegacyVersions: [...PRESERVED_LEGACY_VERSIONS],
      heldPartialVersion: HELD_PARTIAL_VERSION,
      migrationRunnerBlocked: true,
      blockerReason: 'The partially-applied historical migration remains held for owner review; no migration SQL was replayed.'
    });
  } catch (error) {
    if (transactionOpen) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  const apply = process.argv.includes('--apply');
  const approvalArg = process.argv.find(value => value.startsWith('--approval-reference='));
  const approvalReference = approvalArg ? approvalArg.slice('--approval-reference='.length) : undefined;
  const { Pool } = require('pg');
  const env = process.env;
  const targets = validateMigrationTargets(env);
  const pool = new Pool({
    connectionString: targets.stagingOwnerUrl,
    ssl: require('../postgres-ssl').getPostgresSslConfig(env),
    max: 1,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000
  });
  try {
    const identity = await pool.query(
      "SELECT current_database() AS db, current_user AS role, current_setting('neon.branch_id', true) AS branch_id"
    );
    if (identity.rows[0]?.db !== 'neondb' ||
        identity.rows[0]?.role !== 'neondb_owner' ||
        identity.rows[0]?.branch_id !== ARTIFACT.stagingTarget.branchId) {
      throw new Error('Refusing reconciliation: expected neondb, neondb_owner, and the exact reviewed Staging branch');
    }
    const result = await reconcileLedger({ pool, artifact: ARTIFACT, apply, approvalReference });
    console.log('Migration reconciliation result:', JSON.stringify(result));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error('MIGRATION RECONCILIATION FAILED:', error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  ARTIFACT,
  EXPECTED_MANIFEST_VERSIONS,
  HELD_PARTIAL_VERSION,
  PRESERVED_LEGACY_VERSIONS,
  assertApplyApproval,
  reconcileLedger,
  validateArtifact
};
