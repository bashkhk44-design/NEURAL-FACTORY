# Legacy migration source provenance

This file records historical source recovered from the older
`bashkhk44-design/BOSS-WHATSAPP-BOT` repository. It is evidence for
reconciliation only; it is not permission to run SQL or adopt checksums on
shared Staging.

## Recovered source files

The following original migration files were recovered from the historical
`integration/unified-factory-migrations-and-engines` branch:

| Ledger version | Historical file | Git blob SHA |
| --- | --- | --- |
| `008_customer_bot_transport_mode` | `migrations/008_customer_bot_transport_mode.sql` | `299aa2a439eef487c2dac4e5ca99b5085a9877b3` |
| `009_customer_inbox_lease_owner` | `migrations/009_customer_inbox_lease_owner.sql` | `0ebd44702499a59186d41b300dbc56f750d6415f` |
| `010_customer_webhook_processor` | `migrations/010_customer_webhook_processor.sql` | `566ab7c4cc63979ab4e4b01fcc1f086707170e1d` |
| `20261122_cloudflare_customer_queue_outbox` | `migrations/20261122_cloudflare_customer_queue_outbox.sql` | `1d78c05ef28edcb39709d8bd3be62c131bf4da63` |
| `20261123_cancel_non_cloudflare_outbox` | `migrations/20261123_cancel_non_cloudflare_outbox.sql` | `3c385f5efedd42048efe84aeac7a17d537608375` |

The old repository also contains
`migrations/20261119_bot_update_transport.sql` on
`staging/unified-platform-tls-migrations`. Its Git blob SHA is
`27878b0a674fdfd78c02388ed8d515e7fcf20bf4`, identical to the current
NEURAL-FACTORY approved source file. Its reviewed SHA-256 is therefore the
current manifest value, not the Git blob SHA.

The staging-only baseline file
`migrations/000_staging_bootstrap.sql` was recovered from
`ops/cloudflare-staging-isolation` and
`ops/neon-staging-migration-apply`; its Git blob SHA is
`833a620c70480edcd73316507c8210dfdbc086b6`. The historical manual workflow
`.github/workflows/neon-staging-migrations.yml` explicitly lists this file
as a staging baseline, separate from the numbered runner allowlist. This
establishes source provenance, but not by itself proof that every object and
data invariant in the bootstrap is still present.

Git blob SHAs above identify exact Git objects. They are not SQL SHA-256
checksums and must never be copied into a migration checksum column.

## Transport lineage: the apparent column mismatch is explained

The historical sequence is consistent with the observed Staging schema:

1. `20261119_bot_update_transport.sql` adds
   `telegram_bots.update_transport`, its allowed-value check, and the
   active transport index.
2. `008_customer_bot_transport_mode.sql` detects that legacy column and
   renames it to `transport_mode`. PostgreSQL preserves the check and index
   while updating their column references. It also adds the canonical
   `telegram_bots_transport_mode_check`.
3. `010_customer_webhook_processor.sql` adds `webhook_processor`,
   its `node|cloudflare` check, and the active processor index.

This sequence explains why Staging has `transport_mode`, lacks
`update_transport`, and has both
`telegram_bots_update_transport_check` and
`telegram_bots_transport_mode_check` on the canonical column. It resolves
the previously reported source-to-schema discrepancy as a historical rename,
not evidence that the current migration should be run again.

The observed schema remains subject to a read-only invariant comparison:
column type/nullability/default, both check expressions, index definitions,
and the webhook processor index must be checked against these exact sources
before any legacy row can be marked `verified_applied`.

## Other recovered migration effects

- `009_customer_inbox_lease_owner.sql` adds nullable
  `bot_inbound_updates.locked_by` and
  `bot_inbound_updates_processing_owner_idx`. The observed Staging
  column and index are consistent with this source. The separate pending
  ordering index may have come from another migration and is not attributed
  to this file.
- `20261122_cloudflare_customer_queue_outbox.sql` creates the outbox,
  foreign keys, uniqueness constraints, initial state check, and dispatch
  index. The observed table and core constraints are consistent with it.
- `20261123_cancel_non_cloudflare_outbox.sql` extends the state check with
  `cancelled` and cancels pending/publishing rows for Node-owned bots. The
  observed state check is consistent with the schema part of this migration.
  Because Staging currently has no outbox rows or bot rows, the historical
  UPDATE effect cannot be independently verified from data.

## Current disposition after source recovery

Source recovery narrows the unresolved work but does not authorize migration:

- `008_customer_bot_transport_mode`: historical SQL recovered; schema is
  consistent with the intended final state, but complete invariant comparison
  and an explicit reconciliation record are still required.
- `009_customer_inbox_lease_owner`: historical SQL recovered; observed
  column/index are consistent, but complete invariant comparison is still
  required.
- `010_customer_webhook_processor`: historical SQL recovered; observed
  column/check/index are consistent, but complete invariant comparison is
  still required.
- `20261122_cloudflare_customer_queue_outbox`: historical SQL recovered;
  table and structural constraints are consistent, but complete column,
  foreign-key, sequence, and index comparison is still required.
- `20261123_cancel_non_cloudflare_outbox`: historical SQL recovered and
  the cancelled state is present; the data UPDATE cannot be proven because
  both relevant tables are empty.
- `000_staging_bootstrap`: historical staging baseline SQL recovered, but
  its full object-by-object invariants have not yet been compared with the
  current database.

No checksum has been fabricated or written. No migration has been run. The
migration runner must continue to fail closed until a separate reviewed
reconciliation mechanism validates the complete historical state and records
its provenance without replaying old SQL.
