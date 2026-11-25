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
- Six ledger versions are outside the current manifest:
  - `000_staging_bootstrap`
  - `008_customer_bot_transport_mode`
  - `009_customer_inbox_lease_owner`
  - `010_customer_webhook_processor`
  - `20261122_cloudflare_customer_queue_outbox`
  - `20261123_cancel_non_cloudflare_outbox`
- Ten manifest versions are present in the ledger without a checksum.
- The current schema contains legacy transport columns and the Cloudflare outbox,
  but that alone is not proof that every historical migration's full intended
  behavior was applied.

## Required reconciliation procedure

1. Keep production untouched and keep customer webhook processing disabled.
2. Retrieve original SQL or independently documented invariants for each legacy
   ledger version. Do not fabricate checksums for missing source files.
3. Compare every table, column, constraint, index, sequence, grant, and data
   invariant with the exact intended migration effect.
4. Record the evidence and disposition for each legacy version:
   `verified_applied`, `partially_applied`, `not_applied`, or `conflict`.
5. Only after review, introduce a versioned reconciliation artifact that can
   safely adopt verified legacy state without re-running destructive or
   non-idempotent SQL.
6. Run the migration suite against an isolated disposable branch first. Do not
   run migrations against the shared Staging branch until a separate explicit
   approval is given.

## Games scope

The nine active products are media, topups, store, restaurant, booking, services,
support, payments, and custom. The historical Games migration remains in the
numbered inventory as a no-op for compatibility. Existing Games source and data
are not deleted. New product catalog seeding does not include Games.
