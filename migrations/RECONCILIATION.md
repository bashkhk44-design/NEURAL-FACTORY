# Staging migration reconciliation

## Safety rule

The migration runner must not infer that a migration was applied merely because a
ledger row exists. A legacy row without a checksum, or any ledger version outside
the reviewed manifest, blocks the entire migration run before the first SQL body
is executed.

The recovered historical sources and read-only schema comparison are recorded
in [LEGACY_SOURCE_PROVENANCE.md](./LEGACY_SOURCE_PROVENANCE.md). A pure,
read-only planner is implemented in `migrations/reconciliation-plan.js` and
covered by `test/reconciliation-plan.test.js`.

The planner:
- accepts a caller-supplied ledger snapshot, approved SHA-256 manifest, and
  explicitly reviewed schema-evidence version list;
- distinguishes current checksums, eligible-for-manual-adoption rows,
  missing-evidence rows, checksum conflicts, verified legacy rows, partially
  verified legacy rows, and unknown ledger versions;
- never opens a database connection, emits executable SQL, or mutates the
  ledger;
- keeps every legacy row blocked until the production migration runner is
  explicitly updated to consume a reviewed reconciliation artifact;
- always returns `canRunMigrationRunner: false`. It is a review aid, not an
  authorization or a migration runner.

## Observed Staging state (2026-11-25)

- Project: `BOSS-BOT-PLATFORM-STAGING`
- Branch: `staging`
- Database: `neondb`
- The ledger contains 16 rows: ten versions in the current approved
  34-file manifest and six historical versions outside that manifest.
- The ten in-manifest rows have NULL checksums.
- The existing ledger has no `checksum` column. The hardened migration runner
  now checks for that column and stops before any DDL; it no longer adds the
  column automatically to an existing legacy ledger.
- The six historical versions are:
  `000_staging_bootstrap`, `008_customer_bot_transport_mode`,
  `009_customer_inbox_lease_owner`, `010_customer_webhook_processor`,
  `20261122_cloudflare_customer_queue_outbox`, and
  `20261123_cancel_non_cloudflare_outbox`.

## Recovered historical source and schema findings

See `LEGACY_SOURCE_PROVENANCE.md` for exact historical Git blob references,
the recovered transport rename sequence, and object-by-object Staging
comparisons. The previous apparent mismatch between `update_transport` and
`transport_mode` is explained by migration 008 renaming the column created by
`20261119_bot_update_transport`.

Current evidence dispositions:
- `000_staging_bootstrap`: `verified_applied` for declared schema invariants.
- `008_customer_bot_transport_mode`: `verified_applied` for final schema invariants.
- `009_customer_inbox_lease_owner`: `verified_applied` for declared column/index.
- `010_customer_webhook_processor`: `verified_applied` for declared schema invariants; live bot routing is not proven because there are no bot rows.
- `20261122_cloudflare_customer_queue_outbox`: `verified_applied` for declared structural invariants.
- `20261123_cancel_non_cloudflare_outbox`: `partially_applied`; the cancelled state constraint exists, but the historical UPDATE effect cannot be reconstructed because both relevant tables are empty.

The ten checksum-less manifest entries have reviewed source checksums and
matching final schema invariants documented. This makes them candidates for a
separate manual checksum-adoption review; it does not write checksums or
authorize the migration runner.

## Required next steps

1. Keep production untouched and customer webhook processing disabled.
2. Re-fetch the live Staging ledger and schema snapshot immediately before any
   reconciliation review; the recorded inspection is a dated snapshot.
3. Run the read-only planner against that snapshot, with the schema-evidence
   version list supplied explicitly from the reviewed evidence. Every legacy
   row remains a blocker until the runner consumes a reviewed artifact.
4. Independently review the six historical rows, especially the partial
   `20261123_cancel_non_cloudflare_outbox` data effect.
5. Design a separate, versioned, owner-approved ledger reconciliation
   operation. It must preserve every existing row, must never replay legacy
   SQL, must only adopt checksums for exact reviewed current source files,
   and must be tested on a disposable Neon branch first.
6. Do not execute that operation on shared Staging without a separate,
   explicit user approval. Do not run the normal migration runner until the
   reconciliation review is complete.

No database mutation, migration, production change, Cloudflare change, or
webhook activation is authorized by this document or by the planner.

## Games scope

The nine active products are media, topups, store, restaurant, booking, services,
support, payments, and custom. The historical Games migration remains in the
numbered inventory as a no-op for compatibility. Existing Games source and data
are not deleted. New product catalog seeding does not include Games.
