# Staging migration reconciliation

## Implemented safeguards

The read-only planner remains the review surface. A separate executable
reconciliation operation now lives in `migrations/reconcile-ledger.js`,
with its versioned input in `migrations/reconciliation-artifact.json`.

The operation has two modes:

- Default (no flags): repeatable-read, read-only plan. It validates the
  complete expected 16-row Staging ledger and reports the ten checksum
  adoptions that would be made. It does not issue DDL, DML, or migration SQL.
- `--apply`: refuses to run unless the artifact has an owner approval record
  and the caller supplies the exact `--approval-reference=...`. It adds only
  the missing checksum column if needed and updates only the ten exact
  manifest rows from NULL to their reviewed SHA-256 values. It never inserts,
  deletes, or replays a migration row or SQL body.

The six recovered historical rows are preserved byte-for-byte as ledger rows
and are never replayed. This includes `20261123_cancel_non_cloudflare_outbox`:
its original SQL applies the state constraint, performs the cancellation
UPDATE, and writes its ledger row inside one transaction. The exact historical
UPDATE row count cannot be reconstructed, so the row is preserved without
replay; its presence is not treated as an unapplied migration. Any
unexpected/missing row, duplicate, malformed version, or checksum mismatch
aborts the reconciliation transaction.

## Approval and execution boundary

The checked-in artifact is intentionally `pending`. The code and tests are
prepared, but this repository change does not authorize a shared Staging
mutation. Before any apply operation, an owner must refresh the live Staging
ledger and schema snapshot, review the ten exact source checksums and six
historical dispositions, then update the artifact with the actual approver,
timestamp, and approval reference. A separate explicit apply command is
required. Production is rejected by the existing migration target guard.

## Staging evidence snapshot

The evidence snapshot is dated 2026-11-25 and documented in
`LEGACY_SOURCE_PROVENANCE.md`. It is historical evidence, not a substitute
for a fresh read-only check immediately before apply. No Neon mutation,
migration replay, Cloudflare change, webhook activation, or deployment is
performed by the default plan.
