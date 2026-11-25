# Staging migration reconciliation

## Safety rule

The migration runner must not infer that a migration was applied merely because a
ledger row exists. A legacy row without a checksum, or any ledger version outside
the reviewed manifest, blocks the entire migration run before the first SQL body
is executed.

## Current observed Staging state (2026-11-25)

- Project: `BOSS-BOT-PLATFORM-STAGING`
- Branch: `staging`
- Database: `neondb`
- `schema_migrations` has `version`, `description`, and `applied_at`; it has
  no `checksum` column at the time of inspection.
- The ledger contains 16 rows. Ten versions are present in the current
  34-file approved manifest, but none of those ten rows has a recorded checksum.
- Six ledger versions are outside the current manifest:
  - `000_staging_bootstrap`
  - `008_customer_bot_transport_mode`
  - `009_customer_inbox_lease_owner`
  - `010_customer_webhook_processor`
  - `20261122_cloudflare_customer_queue_outbox`
  - `20261123_cancel_non_cloudflare_outbox`
- The current schema contains legacy transport columns and the Cloudflare outbox,
  but that alone is not proof that every historical migration's full intended
  behavior was applied.

## Read-only schema evidence collected (2026-11-25)

The following observations were queried directly from the shared Staging branch.
No rows or schema objects were changed.

### Customer bot transport and webhook processor

- `telegram_bots.transport_mode` exists as `TEXT NOT NULL DEFAULT 'polling'`.
- Its check constraints permit `polling` and `webhook`; the schema currently
  contains both `telegram_bots_transport_mode_check` and
  `telegram_bots_update_transport_check` on that same column.
- `telegram_bots_active_transport_idx` indexes
  `(transport_mode, id)` for active bots.
- `telegram_bots.webhook_processor` exists as
  `TEXT NOT NULL DEFAULT 'node'`, with a check constraint permitting
  `node` and `cloudflare`, and an active processor index.
- The table currently contains zero bot rows, so no live bot assignment can be
  used to validate the processor-routing behavior.

### Customer inbox lease ownership

- `bot_inbound_updates.locked_by` exists as nullable `TEXT`.
- The table has `bot_inbound_updates_pending_order_idx` and
  `bot_inbound_updates_processing_owner_idx`.
- The table currently has no rows, so the data-preservation and active-lease
  behavior cannot be validated from existing records.

### Cloudflare customer queue outbox

- `cloudflare_customer_queue_outbox` exists with job, bot, update, state,
  attempt, scheduling, lock, publication, error, and creation fields.
- Its observed constraints include foreign keys to `platform_jobs` and
  `telegram_bots`, unique constraints for `job_id` and
  `(bot_id, update_id)`, non-negative attempts, and the states
  `pending`, `publishing`, `published`, and `cancelled`.
- Its dispatch and uniqueness indexes exist.
- The table currently contains zero rows. Therefore the historical cancellation
  effect attributed to `20261123_cancel_non_cloudflare_outbox` cannot be
  confirmed from current data.

### Source-to-schema discrepancy requiring resolution

The current approved source file
`migrations/20261119_bot_update_transport.sql` adds and indexes a column named
`update_transport`. The live Staging schema instead has `transport_mode` and
does not have `update_transport`. The ledger row for
`20261119_bot_update_transport` has no checksum, and the original source for
legacy `008_customer_bot_transport_mode` is not present in the current
migration directory. The duplicate transport check-constraint names above add
to the evidence that the historical and current migration lineages differ.

This is a concrete unresolved mismatch. Do not mark either transport migration
as verified, fabricate a checksum, or run the current migration source against
Staging to try to repair it.

## Provisional legacy dispositions

These are evidence classifications, not permission to mutate Staging:

| Ledger version | Provisional disposition | Evidence / limitation |
| --- | --- | --- |
| `000_staging_bootstrap` | unresolved | Original SQL and authoritative baseline are unavailable. |
| `008_customer_bot_transport_mode` | partially_applied (schema evidence only) | `transport_mode`, allowed-value checks, and active index exist; original SQL is unavailable. |
| `009_customer_inbox_lease_owner` | partially_applied (schema evidence only) | `locked_by` and lease-related indexes exist; original SQL is unavailable. |
| `010_customer_webhook_processor` | partially_applied (schema evidence only) | `webhook_processor`, allowed-value check, and active index exist; original SQL is unavailable. |
| `20261122_cloudflare_customer_queue_outbox` | partially_applied (schema evidence only) | Outbox table, constraints, and indexes exist; original SQL is unavailable and the table is empty. |
| `20261123_cancel_non_cloudflare_outbox` | unresolved | Outbox and bot tables are empty, so the alleged cancellation effect cannot be established. |

The approved-manifest entry `20261119_bot_update_transport` is also unresolved:
its current source expects `update_transport`, which is absent from Staging, and
its ledger checksum is NULL. This source-to-schema mismatch must be resolved
before any checksum adoption or migration-runner authorization.

## Required reconciliation procedure

1. Keep production untouched and keep customer webhook processing disabled.
2. Retrieve original SQL or independently documented invariants for each legacy
   ledger version. Do not fabricate checksums for missing source files.
3. Resolve the `update_transport` versus `transport_mode` lineage mismatch
   against an authoritative historical source before adopting any checksum.
4. Compare every table, column, constraint, index, sequence, grant, and data
   invariant with the exact intended migration effect.
5. Record the evidence and final disposition for each legacy version:
   `verified_applied`, `partially_applied`, `not_applied`, or `conflict`.
6. Only after review, introduce a versioned reconciliation artifact that can
   safely adopt verified legacy state without re-running destructive or
   non-idempotent SQL.
7. Run the migration suite against an isolated disposable branch first. Do not
   run migrations against the shared Staging branch until a separate explicit
   approval is given.

## Games scope

The nine active products are media, topups, store, restaurant, booking, services,
support, payments, and custom. The historical Games migration remains in the
numbered inventory as a no-op for compatibility. Existing Games source and data
are not deleted. New product catalog seeding does not include Games.
