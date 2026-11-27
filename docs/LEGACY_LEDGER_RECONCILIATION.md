# Legacy migration ledger reconciliation

The migration runner recognizes exactly six recovered historical ledger versions
that are intentionally outside the current approved SQL manifest:

- `000_staging_bootstrap`
- `008_customer_bot_transport_mode`
- `009_customer_inbox_lease_owner`
- `010_customer_webhook_processor`
- `20261122_cloudflare_customer_queue_outbox`
- `20261123_cancel_non_cloudflare_outbox`

## Runtime behavior

Before running any current manifest migration, the runner performs one
version-specific, read-only PostgreSQL verification query for every matching
legacy ledger row. A row is accepted only when its checksum is NULL and its
schema/data invariants return exactly `verified = true`.

Accepted rows are reported in `legacySkipped`. The runner does not:

- replay the recovered historical SQL;
- insert, update, or delete a legacy ledger row;
- manufacture or adopt a checksum for a legacy row.

A non-NULL legacy checksum, failed verifier, or unknown out-of-manifest
version stops the runner before any current migration SQL begins. The
verification queries are fixed in `migrations/runner.js` and are covered by
read-only/allowlist tests.

## Special handling: outbox cancellation

The historical cancellation migration changed the outbox state constraint
and cancelled pending/publishing rows owned by the Node processor. Its
historical affected-row count cannot be reconstructed. The runtime verifier
therefore requires the final constraint to allow `cancelled` and rejects
reconciliation while any Node-owned outbox row remains pending or publishing.
It does not attempt to recreate the historical UPDATE.

## Scope and safety

This mechanism resolves only the six known legacy ledger entries. It does not
approve or apply any of the 25 current manifest migrations that are absent
from the ledger, and it does not resolve partially applied current migrations.
Those migrations still require separate SQL-to-schema reconciliation before
the normal runner can safely complete. No production database is targeted by
this mechanism.

## CI trigger correction — 2026-11-27

The repository's `AI Suite Quality` workflow previously filtered pull-request base branches to `main`, selected feature branches, and `nine-engine-*`; the stacked `phase0/*` base branches were excluded, so this PR could remain without a workflow run despite containing runner and test changes. The workflow now includes `phase0/**` in both push and pull-request branch filters on this PR's base branch. CI must complete on this updated head before this reconciliation change is accepted.
