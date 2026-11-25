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
as a staging baseline, separate from the numbered runner allowlist.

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

## Read-only Staging comparison (2026-11-25)

The following checks were performed against project
`red-scene-64315357`, branch `br-royal-credit-be4ws4za`, database
`neondb`. All SQL was read-only.

### `000_staging_bootstrap`

All 14 application tables declared by the recovered bootstrap exist:
`telegram_bots`, `clients`, `client_projects`,
`client_conversations`, `project_specs`, `project_events`,
`client_intake_sessions`, `project_secrets`, `project_ai_jobs`,
`project_ai_job_attempts`, `project_build_approvals`,
`project_release_candidates`, `project_release_approvals`, and
`project_deployment_authorizations`.

Their bootstrap columns, types, nullability, defaults, primary/unique keys,
foreign keys, checks, and declared indexes were compared with the recovered
SQL and are present. Additional columns, constraints, and indexes belong to
later migrations and are not treated as bootstrap requirements. The
`schema_migrations` table and `000_staging_bootstrap` ledger row are also
present.

Disposition: `verified_applied` for the bootstrap's declared schema
invariants. This is not a claim that later application behavior is live.

### Manifest migrations `001` through `007`

The current approved source files were fetched from the PR #43 branch and
compared with the read-only Staging catalog:

- `001_foundation_database`: ownership columns and constraints on
  `telegram_bots`; `bot_runtime_status`, `bot_inbound_updates`,
  `platform_jobs`, `ai_usage`, and `platform_audit_logs`; their
  declared keys, checks, foreign keys, and indexes are present.
- `002_distributed_bot_worker_indexes`: both
  `bot_runtime_status_lease_idx` and
  `telegram_bots_active_runtime_idx` are present with the declared
  definitions.
- `003_bot_runtime_commands`: `bot_runtime_commands`, its action/status/
  attempts checks, bot foreign key, and claim index are present.
- `004_manager_command_recovery`: nullable `claimed_by` and
  `claimed_at` columns and `bot_runtime_commands_recovery_idx` are present.
- `005_worker_health_heartbeats`: `bot_worker_status`, its status and
  capacity checks, primary key, and heartbeat index are present.
- `006_auto_remediation_audit`: `bot_auto_remediation_attempts`, its
  status check, bot foreign key, pending uniqueness index, history index,
  and `bot_runtime_commands.auto_remediation_attempt_id` foreign key are
  present.
- `007_platform_bot_inbox`: `platform_bot_inbound_updates`, identity/
  update/payload/state/attempt constraints, unique identity/update key, and
  both claim and received indexes are present.

Disposition: `verified_applied` for the declared schema invariants of
these seven migrations.

### `20261118_bot_runtime_status` and
`20261119_bot_inbound_update_lease_owner`

Both runtime-status indexes declared by the 20261118 migration are present:
`bot_runtime_status_worker_heartbeat_idx` and
`bot_runtime_status_status_heartbeat_idx`.

The 20261119 inbox lease migration's nullable
`bot_inbound_updates.locked_by TEXT` and
`bot_inbound_updates_pending_order_idx` are present. The separate
`bot_inbound_updates_processing_owner_idx` belongs to the recovered
legacy 009 migration.

Disposition: `verified_applied` for the declared schema invariants.

### `008_customer_bot_transport_mode` and
`20261119_bot_update_transport`

Staging has `telegram_bots.transport_mode TEXT NOT NULL DEFAULT 'polling'`,
both expected allowed-value checks on that same column, and the active
transport index on `(transport_mode, id)`. It has no
`update_transport` column. This matches the recovered sequence in which
the 20261119 migration added `update_transport` and migration 008 renamed
it to `transport_mode`.

Disposition: `verified_applied` for the final schema invariants of both
steps. No transport value was changed by this audit.

### `009_customer_inbox_lease_owner`

Staging has nullable `bot_inbound_updates.locked_by TEXT` and the
`bot_inbound_updates_processing_owner_idx` on
`(locked_by, locked_at)` for processing rows. The additional pending-order
index is present but is not attributed to this migration.

Disposition: `verified_applied` for the declared column and index.

### `010_customer_webhook_processor`

Staging has `webhook_processor TEXT NOT NULL DEFAULT 'node'`, the check
limiting values to `node|cloudflare`, and the active index on
`(webhook_processor, transport_mode, id)`.

Disposition: `verified_applied` for the declared schema invariants. There
are currently zero Telegram bot rows, so no runtime processor assignment or
routing behavior has been proven.

### `20261122_cloudflare_customer_queue_outbox`

Staging has the declared outbox columns, foreign keys to
`platform_jobs` and `telegram_bots`, unique `job_id`, unique
`(bot_id, update_id)`, non-negative attempts check, and dispatch index.
The table has zero rows.

Disposition: `verified_applied` for the declared structural invariants.

### `20261123_cancel_non_cloudflare_outbox`

Staging has the state constraint allowing
`pending|publishing|published|cancelled`. Both the outbox and Telegram bot
tables currently have zero rows, so there are no pending/publishing rows
requiring cancellation now. The schema effect is present; the historical
UPDATE's affected-row count at migration time cannot be reconstructed.

Disposition: `preserve_without_replay`. The source wraps the state-constraint
change, cancellation UPDATE, and matching ledger-row insert in one explicit
`BEGIN`/`COMMIT` transaction. Staging contains the matching ledger row and
constraint definition, which is consistent with that transaction having
committed. The exact number of rows changed at that historical time cannot
be reconstructed; that uncertainty is a reason never to replay the UPDATE,
not a reason to treat the committed historical row as an unapplied migration.
The current outbox and bot tables are empty.

## Remaining checksum reconciliation

The six out-of-manifest ledger versions now have recovered source and
schema evidence as described above. This does not by itself authorize
adoption or removal of those ledger rows.

Ten ledger versions are also present in the current approved manifest but
have NULL checksums. Their source files and final schema invariants have now
been reviewed: `001_foundation_database` through
`007_platform_bot_inbox`, `20261118_bot_runtime_status`,
`20261119_bot_inbound_update_lease_owner`, and
`20261119_bot_update_transport`. The final schema state is consistent
with those approved sources, but no checksum has been written to the
database. A separate reconciliation mechanism must still record and
authorize checksum adoption for these ten rows and account for the six
historical ledger versions before the runner can proceed.

No checksum has been fabricated or written. No migration has been run.
No Staging data, production data, Cloudflare configuration, or webhook
mode was changed.
