# Staging Migration Reconciliation Audit — 2026-11-27

## Scope and safety boundary

This report records a read-only inspection of Neon project `BOSS-BOT-PLATFORM-STAGING`, branch `staging` (`br-royal-credit-be4ws4za`), database `neondb`, against repository branch `phase0/combined-phase0-pr62-pr63` at `a860ea865c37fa7a4310418cc4404c95f3989be9`.

No SQL writes, DDL, DML, grants, migration execution, credential changes, or production operations were performed. This report is evidence and a proposed execution gate, not authorization to mutate the database.

## Verified ledger facts

The live `public.schema_migrations` table contains 16 rows:

- Ten rows have non-NULL SHA-256 checksums.
- All ten full checksum values exactly match the corresponding entries in `migrations/runner.js`'s 35-entry `APPROVED_MIGRATION_CHECKSUMS` manifest.
- Six rows have NULL checksums and are historical entries outside the current manifest:
  - `000_staging_bootstrap`
  - `008_customer_bot_transport_mode`
  - `009_customer_inbox_lease_owner`
  - `010_customer_webhook_processor`
  - `20261122_cloudflare_customer_queue_outbox`
  - `20261123_cancel_non_cloudflare_outbox`

The six historical rows are not safe to replay or silently adopt. Their provenance and schema effects must be assessed individually. The existing migration runner rejects these rows because they are not in its approved manifest; it also rejects NULL checksums for known versions.

## Missing and partially present schema evidence

Read-only catalog inspection confirmed that the following relations are absent on staging:

- Product-engine core and conversation infrastructure:
  - `product_engine_records`
  - `product_engine_conversation_sessions`
  - `product_engine_update_receipts`
  - `product_engine_conversation_outbox`
  - `product_engine_result_notifications`
- Capability registry:
  - `product_catalog`
  - `capability_definitions`
  - `capability_dependencies`
  - `product_capabilities`
  - `project_capability_profiles`
  - `project_capability_items`
- Native engine relations:
  - `store_products`, `store_checkout_quotes`, `store_stock_reservations`, `store_customer_carts`
  - `restaurant_menu_items`, `restaurant_order_quotes`
  - `booking_services`, `booking_slots`, `booking_reservations`
  - `service_catalog`, `service_work_items`
- Additional checked items:
  - `project_staff`
  - `manual_payment_intents`
  - `media_sources`, `media_assets`
  - `topup_offers`, `topup_quotes`, `topup_work_items`

The catalog checks also found `project_ai_jobs.updated_at`, `completed_at`, and `error` already present, while `retry_cycle` is absent from both `project_ai_jobs` and `project_ai_job_attempts`. The retry-cycle checks and attempt-cycle index are absent. This is a partially present migration target and must be handled by inspecting exact columns, constraints, and index definitions before applying the migration.

## Ingress permission evidence

The role `boss_cf_queue_staging` exists. The active `cloudflare/wrangler.staging.jsonc` binds Hyperdrive config `a10d6fde0bc345a286a25de4789382db` (`boss-bot-platform-staging-neon-isolated`), whose Cloudflare origin metadata identifies `boss_cf_queue_staging` as its database user. On the audited staging branch it has none of the expected column-level SELECT/INSERT/UPDATE privileges on `public.platform_bot_inbound_updates`, and lacks USAGE on `platform_bot_inbound_updates_id_seq`. The separate Hyperdrive config `82180f393f7f41478ddcb93404eb5e05` uses `hyperdrive_user`; that identity is not the user configured in the active Wrangler staging binding. The current ingress grant migration targets the correct runtime role, but its grant effects are absent on the audited staging branch.

The approved migration `20261125_platform_ingress_role_grants.sql` grants privileges to `boss_cf_queue_staging` only when the role exists. The migration's effect is therefore not present in the observed staging state. Do not compensate with ad-hoc grants; use the reviewed migration after verifying the intended runtime role and least-privilege model.

## Current runner blocker

The current runner's manifest contains 35 migrations. Ten are recorded with exact matching checksums. Twenty-five manifest versions are not recorded in the ledger. The runner will encounter the six unrecognized historical rows before it can apply any missing manifest migration, and will stop.

Absence from the ledger is not by itself proof that every statement in a migration is absent. The inspection above establishes concrete missing relations and partial state, but a complete preflight must compare every migration's complete effects: tables, columns, constraints, indexes, triggers, functions, grants, and data transformations.

## Required reconciliation workflow

1. Preserve the six historical ledger rows. Never delete them, replay them, or assign invented checksums.
2. Compare each historical migration's provenance to the live schema. Classify each as verified-applied, partially-applied, or unresolved. The historical cancellation migration remains unresolved where its data UPDATE effect cannot be reconstructed from an empty snapshot.
3. For every one of the 25 unrecorded manifest migrations, inspect all effects against `pg_catalog` and relevant data invariants. Classify as fully absent, fully present, partially present, or unresolved.
4. For partially present migrations, prepare a reviewed, idempotent reconciliation migration or a narrowly scoped corrective migration. Do not alter the historical source migration or its approved checksum to disguise drift.
5. Verify migration order and dependency edges from the manifest's declared order. In particular, the product-engine records migration precedes engine-specific tables and the bot-binding migration follows creation of `product_engine_records`.
6. Run the reconciliation and migration sequence only on a disposable child branch of staging first. Compare before/after schema snapshots and run the migration, database, and application integration tests there.
7. Only after the disposable-branch result is reviewed should a separate explicit approval be requested for applying the reviewed plan to staging.

## Execution gate

**Blocked — read-only audit complete; no database mutation authorized or performed.**

Unresolved items before a staging write:
- Full effects audit for all 25 unrecorded manifest migrations.
- Individual classification of the six historical rows, including the partially evidenced historical cancellation migration.
- Exact diff of all pre-existing objects touched by partially applied migrations.
- Verification of the intended Cloudflare ingress database role and the least-privilege grants.
- Disposable child-branch rehearsal with a complete post-migration schema and test report.

## Source references

- `migrations/runner.js`
- `migrations/reconciliation-plan.js`
- `migrations/LEGACY_SOURCE_PROVENANCE.md`
- `docs/NINE_ENGINE_PRODUCTION_READINESS_PLAN.md`

## Disposable rehearsal verification — 2026-11-27

On child branch `neural-factory-reconciliation-rehearsal-2026-11-27` (parent: `staging`), the exact effects of the two already-approved migrations were exercised independently, without running the migration runner or changing the ledger:

- `20261124_project_ai_job_retry_cycles.sql`: both retry-cycle columns, both positive-value constraints, and `project_ai_job_attempts_cycle_idx` were created and verified. Both AI job tables contained zero rows, so no existing job data was rewritten.
- `20261125_platform_ingress_role_grants.sql`: all seven required column privileges and sequence USAGE were granted to the actual Cloudflare staging Hyperdrive database user, `boss_cf_queue_staging`, and verified.
- The rehearsal ledger remained at 16 rows, including all six historical NULL-checksum rows. No checksum was invented and no historical SQL was replayed.
- The parent `staging` branch was not modified; it still lacks the retry-cycle fields and the ingress role grants. These rehearsal changes are not a staging deployment or migration-runner acceptance.

The full 25-migration sequence remains gated on CI and a complete ordered rehearsal.
