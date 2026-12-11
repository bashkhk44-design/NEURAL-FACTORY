'use strict';

// Read-only reconciliation planner. This module never opens a database
// connection and never emits executable SQL or mutates a migration ledger.

const LEGACY_MIGRATION_EVIDENCE = Object.freeze({
  '000_staging_bootstrap': {
    disposition: 'verified_applied',
    sourceRef: 'bashkhk44-design/BOSS-WHATSAPP-BOT@ops/cloudflare-staging-isolation',
    sourceBlob: '833a620c70480edcd73316507c8210dfdbc086b6',
    evidence: 'Bootstrap schema invariants compared against the recovered SQL.'
  },
  '008_customer_bot_transport_mode': {
    disposition: 'verified_applied',
    sourceRef: 'bashkhk44-design/BOSS-WHATSAPP-BOT@integration/unified-factory-migrations-and-engines',
    sourceBlob: '299aa2a439eef487c2dac4e5ca99b5085a9877b3',
    evidence: 'Historical rename from update_transport to transport_mode verified against final schema.'
  },
  '009_customer_inbox_lease_owner': {
    disposition: 'verified_applied',
    sourceRef: 'bashkhk44-design/BOSS-WHATSAPP-BOT@integration/unified-factory-migrations-and-engines',
    sourceBlob: '0ebd44702499a59186d41b300dbc56f750d6415f',
    evidence: 'locked_by column and processing-owner index verified.'
  },
  '010_customer_webhook_processor': {
    disposition: 'verified_applied',
    sourceRef: 'bashkhk44-design/BOSS-WHATSAPP-BOT@integration/unified-factory-migrations-and-engines',
    sourceBlob: '566ab7c4cc63979ab4e4b01fcc1f086707170e1d',
    evidence: 'webhook_processor column, check, and active index verified; no live bot routing proven.'
  },
  '20261122_cloudflare_customer_queue_outbox': {
    disposition: 'verified_applied',
    sourceRef: 'bashkhk44-design/BOSS-WHATSAPP-BOT@integration/unified-factory-migrations-and-engines',
    sourceBlob: '1d78c05ef28edcb39709d8bd3be62c131bf4da63',
    evidence: 'Outbox columns, foreign keys, uniqueness, state and dispatch index verified.'
  },
  '20261123_cancel_non_cloudflare_outbox': {
    disposition: 'partially_applied',
    sourceRef: 'bashkhk44-design/BOSS-WHATSAPP-BOT@integration/unified-factory-migrations-and-engines',
    sourceBlob: '3c385f5efedd42048efe84aeac7a17d537608375',
    evidence: 'Cancelled state constraint verified; historical UPDATE effect cannot be reconstructed from empty tables.'
  }
});

function buildReconciliationPlan({
  ledgerRows,
  approvedChecksums,
  verifiedSchemaVersions = [],
  legacyEvidence = LEGACY_MIGRATION_EVIDENCE
}) {
  if (!Array.isArray(ledgerRows)) throw new TypeError('ledgerRows must be an array');
  if (!approvedChecksums || typeof approvedChecksums !== 'object' || Array.isArray(approvedChecksums)) {
    throw new TypeError('approvedChecksums must be an object');
  }
  const schemaVerified = new Set(verifiedSchemaVersions);
  const seen = new Set();
  const entries = [];

  for (const row of ledgerRows) {
    if (!row || typeof row.version !== 'string' || !row.version.trim()) {
      throw new TypeError('Every ledger row must have a non-empty version');
    }
    if (seen.has(row.version)) throw new Error('Duplicate ledger version: ' + row.version);
    seen.add(row.version);

    if (Object.prototype.hasOwnProperty.call(approvedChecksums, row.version)) {
      const checksum = approvedChecksums[row.version];
      if (typeof checksum !== 'string' || !/^[a-f0-9]{64}$/.test(checksum)) {
        throw new Error('Invalid approved checksum for ' + row.version);
      }
      if (row.checksum === checksum) {
        entries.push({ version: row.version, status: 'verified_current', action: 'keep', checksum });
      } else if (row.checksum == null && schemaVerified.has(row.version)) {
        entries.push({
          version: row.version,
          status: 'eligible_for_reviewed_adoption',
          action: 'manual_approval_required',
          proposedChecksum: checksum
        });
      } else if (row.checksum == null) {
        entries.push({
          version: row.version,
          status: 'blocked_missing_schema_evidence',
          action: 'inspect_schema_before_adoption'
        });
      } else {
        entries.push({
          version: row.version,
          status: 'conflict_checksum_mismatch',
          action: 'stop_and_investigate',
          recordedChecksum: row.checksum,
          approvedChecksum: checksum
        });
      }
      continue;
    }

    const legacy = legacyEvidence[row.version];
    if (!legacy) {
      entries.push({
        version: row.version,
        status: 'conflict_unrecognized_ledger_entry',
        action: 'stop_and_recover_source'
      });
      continue;
    }

    if (row.checksum != null) {
      entries.push({
        version: row.version,
        status: 'legacy_checksum_unverified',
        action: 'preserve_row_and_verify_recorded_checksum',
        sourceRef: legacy.sourceRef,
        sourceBlob: legacy.sourceBlob,
        evidence: legacy.evidence
      });
    } else if (legacy.disposition === 'verified_applied') {
      entries.push({
        version: row.version,
        status: 'legacy_schema_verified_source_recovered',
        action: 'preserve_row_no_replay',
        sourceRef: legacy.sourceRef,
        sourceBlob: legacy.sourceBlob,
        evidence: legacy.evidence
      });
    } else {
      entries.push({
        version: row.version,
        status: 'legacy_partially_verified',
        action: 'preserve_row_and_complete_review',
        sourceRef: legacy.sourceRef,
        sourceBlob: legacy.sourceBlob,
        evidence: legacy.evidence
      });
    }
  }

  // This planner is deliberately read-only and does not execute the
  // runner's live, version-specific schema verifiers. Recovered source/schema
  // evidence is not a substitute for checking the current database, so known
  // legacy rows remain pending until the runner independently verifies them.
  // The runner has its own explicit legacy verifier registry and never replays
  // these historical migrations.
  const blocking = entries.filter(entry => entry.status !== 'verified_current');

  return Object.freeze({
    mode: 'read_only_plan',
    canRunMigrationRunner: false,
    ledgerCount: entries.length,
    entries,
    blockingCount: blocking.length,
    blockingVersions: blocking.map(entry => entry.version),
    safety: [
      'No database connection was opened.',
      'No ledger row was inserted, updated, or deleted.',
      'No migration SQL was executed.',
      'Legacy migrations must never be replayed merely to repair ledger metadata.',
      'Manual approval and an independently reviewed reconciliation procedure are required before checksum adoption.'
    ]
  });
}

module.exports = { LEGACY_MIGRATION_EVIDENCE, buildReconciliationPlan };
