# Phase 2 — Repository and Feature Comparison (2026-11-26)

## Scope and method

This is an evidence-based comparison of the preserved destination PRs #10, #11, #12, #44 and #47 against the current `main` tree. It uses live GitHub PR metadata, paginated changed-file lists, commit comparisons, and recursive Git tree/blob SHA comparisons. A matching path is not treated as proof of feature equivalence; identical blob SHAs establish exact file identity, while differing blobs require semantic review.

No source code was merged or changed, no branch was deleted, and no database, migration, Cloudflare, secret, webhook, or deployment setting was modified.

## Current destination baseline

- Repository: `bashkhk44-design/NEURAL-FACTORY`
- `main` baseline observed in the PR comparisons: `5f6855050bca2f8009ca99d6f469cb875f819071`
- Current `main` tree: 369 paths; recursive tree response was not truncated.
- Current main contains the core runtime composition in `worker.js`: `telegram.update` is registered with `createTelegramUpdateHandler`, the product-engine Telegram runtime is injected, platform handlers are composed, and the project-analysis worker is imported.
- Current main's `bot-runtime.js` includes pre-acquired fencing leases, lease-generation checks, claimed-bot startup, and periodic current-release authorization checks for polling bots.
- Current main's intake runtime contains persisted intake sessions, AI-driven turns, review/approval callbacks, and webhook runtime support.
- Current main's product registry contains nine active engines (media, topups, store, restaurant, booking, services, support, payments, custom); Games is explicitly disabled and retained only as compatibility material.
- Current main includes the read-only migration reconciliation planner. Its documented contract never writes the ledger and keeps legacy rows blocked; the migration runner does not silently adopt unknown or checksum-less legacy ledger entries.

## PR-by-PR disposition

### PR #10 — customer bot ownership, runtime fencing, controls

- Status: open, Draft, unmerged. Branch: `factory-unification-2026-11-24`.
- Compare against main: 28 commits ahead / 116 behind; 18 PR changed paths.
- Recursive branch tree: 190 files; 167 blobs identical to main, 23 blobs differ, zero branch-only paths.
- Relevant overlapping paths include `bot-runtime.js`, `customer-bot-worker.js`, `telegram-master.js`, `telegram-update-handler.js`, `worker.js`, migration runner and related tests.
- Current main already has the fencing and customer ownership mechanisms, including lease-generation enforcement and claimed startup. The branch's changed files are therefore not missing-by-path features. The 23 content differences must be reviewed against current main; do not merge the branch wholesale.
- Disposition: **SUPERSEDED / RECONCILE SELECTED DELTAS ONLY**. No evidence supports a direct merge.

### PR #10 — focused ownership/runtime and AI-attempt review (2026-11-26)

### Mainline reconciliation

- Re-read the current `main` implementations of `bot-runtime.js`, `customer-bot-worker.js`, and `project-ai-jobs.js`. Main already contains pre-acquired monotonic `lease_generation` claims, worker/generation/heartbeat-scoped status writes, startup ownership rechecks, serialized per-bot local operations, lease-fenced manager stop, current release authorization checks, and job/attempt row-lock ordering for completion and failure.
- Main also contains the project/client ownership binding and approved-release gate for customer-bot registration, plus retry-cycle identity and stale-attempt rejection. These are not missing wholesale features to port from PR #10.
- PR #10 remains 28 commits ahead and 116 behind `main`, with 18 changed paths and no branch-only paths in the prior tree inventory. The comparison is structurally divergent; its patch is not a safe merge unit.

### Residual review notes

- Static inspection confirms the principal fencing predicates are present in main, but does not establish cross-process race correctness under concurrent PostgreSQL transactions. Existing integration tests and CI provide useful evidence, but no fresh test execution was performed during this focused source review.
- The runtime status writer permits updates only while the database status is `starting`, `running`, or `retrying`. Terminal transitions can therefore produce a later duplicate persistence attempt that affects no row; this should be checked against log noise and shutdown behavior, but the inspected path does not establish that a newer lease can be overwritten.
- PR #10's migration-runner changes include a fixed approved migration inventory and checksum checks. Main has its own evolved reconciliation and guard logic; do not transplant the older runner or its manifest without comparing every currently approved migration and ledger state.
- The PR's manager-command changes are also not to be assumed superior solely because they are fenced: verify stop/start/restart behavior across separate worker processes and generation changes with PostgreSQL-backed concurrency tests before selecting any delta.

**Disposition after focused review:** Keep PR #10 **SUPERSEDED / RECONCILE SELECTED DELTAS ONLY**. No wholesale merge. The next useful proof is a dedicated multi-worker PostgreSQL race suite for claim-vs-claim, stale-generation status writes, manager stop-vs-reclaim, and AI attempt completion-vs-recovery.

## PR #11 — durable AI worker and customer clarification lifecycle

- Status: open, Draft, unmerged. Branch: `durable-project-ai-worker-unification-2026-11-24`.
- Compare against main: 62 commits ahead / 116 behind; 33 PR changed paths.
- Recursive branch tree: 201 files; 179 blobs identical to main, 22 blobs differ, zero branch-only paths.
- Its changed paths overlap PR #10 and current main in `worker.js`, `intake-bot.js`, `project-ai-worker.js`, `project-ai-jobs.js`, `project-spec-clarifications.js`, migration runner and tests.
- Current main already contains the durable project-analysis worker, retry-cycle handling, persisted clarification/session flow, and worker composition. PR #11 is not an independent missing subsystem; its overlapping edits must be reconciled with current main.
- Disposition: **SUPERSEDED / RECONCILE SELECTED DELTAS ONLY**. Do not merge the branch wholesale or merge it independently of PR #10.

### PR #11 — focused durable AI and clarification lifecycle review (2026-11-26)

### Mainline reconciliation

- Current `main` contains and wires `project-ai-worker.js` from `worker.js`, including queued ANALYST/DESIGNER claims, bounded retry cycles, heartbeats, expired-job recovery, current-spec validation, attempt ownership, and stale-result rejection.
- Current `main` also contains `project-analysis-contract.js` and `gemini-analyst.js` structured JSON normalization. Analysis readiness is derived from validated blocking questions and risks rather than trusting a model-supplied readiness field.
- Current `main` contains the persisted customer clarification lifecycle in `project-spec-clarifications.js` and `intake-bot.js`: pending request creation, customer answer ownership by Telegram ID, update-id idempotency, new approved spec version, and queued re-analysis.
- Worker composition is already present in `worker.js`; PR #11 is not the missing source of these broad features.

### Residual delivery and lifecycle gaps

- `markClientClarificationDeliveryFailed` marks a failed Telegram delivery as `delivery_failed`; the inspected flow does not enqueue a durable retry for that request. The customer-facing pending-request lookup selects only `pending`, so a failed delivery is not automatically recoverable by the customer.
- The AI worker's `defaultAdminNotifier` sends directly through Telegram Bot API. Completion, retry-exhaustion, and recovery notifications are best-effort; failures are logged but not persisted to a durable notification outbox.
- Existing source inspection confirms update-id deduplication and client/project row locking, but this review did not execute concurrent PostgreSQL tests. Keep concurrency, duplicate webhook delivery, stale-spec, and delivery-failure recovery tests as required evidence.
- The PR is 62 commits ahead and 116 behind `main`, with 33 changed paths and no branch-only paths in the prior tree inventory. It is structurally divergent and includes already-integrated runtime and migration changes.

**Disposition after focused review:** Keep PR #11 **SUPERSEDED / RECONCILE SELECTED DELTAS ONLY**. Do not merge wholesale. The highest-value remaining work is a durable clarification-delivery retry path and durable AI notification outbox, followed by PostgreSQL-backed idempotency and race tests.

## PR #12 — product engine kernel and nine workflow contracts

- Status: open, Draft, unmerged. Branch: `product-engine-kernel-unification-2026-11-24`.
- Compare against main: 96 commits ahead / 116 behind; 127 PR changed paths.
- Recursive branch tree: 293 files; 216 blobs identical to main, 77 blobs differ, zero branch-only paths.
- Current main already contains the product-engine runtime, conversation controller/repository, durable outbox and result-notification workers, Telegram authorization/runtime modules, workflow handlers, and the nine active engine modules. Main also contains later Games retirement and immutable registry migration work.
- The 77 differing blobs show that this old branch is not byte-identical to main, but none of its paths is unique to the branch. This is a strong reason to compare behavior and contracts, not to re-import the entire kernel.
- Disposition: **FEATURE PATHS PRESENT; BRANCH CONTENT DIVERGED**. Reconcile only a demonstrable missing behavior or test; no wholesale merge.

### PR #12 — focused product-engine kernel and readiness review (2026-11-26)

### Mainline reconciliation

- The current `main` contains the product-engine registry, service/runtime, conversation controller and repository, persisted sessions, PostgreSQL outbox, result-notification repository/worker, Telegram runtime/authorizers, workflow handlers, capability registry, and the nine active engine modules.
- The active registry contains media, topups, store, restaurant, booking, services, support, payments, and custom. Games is intentionally excluded from the active registry; compatibility/runtime files remain but do not make Games an active engine.
- Current `product-engine-readiness.js` requires `implementationStatus === 'implemented'`, acceptance evidence, no unresolved integrations, and ready adapters. A direct read of all nine active `product-engines/*.js` definitions shows `implementationStatus: 'contract_only'` for every one. Therefore, the presence of workflow/service code and passing workflow tests must not be represented as production-ready customer engines.
- The current capability registry validates configuration schemas, rejects secret material, and fingerprints canonical configuration. The current migration `20261126_immutable_registry_definitions.sql` adds immutability guards for versioned catalog/capability definitions and mappings; its SQL is not proof that the migration has been applied to the live Neon ledger.

### Residual readiness and integration gaps

- Nine active engine contracts exist, but all nine remain `contract_only`; the readiness predicate correctly keeps them unready until implementation status, acceptance evidence, adapter readiness, and unresolved-integration checks are satisfied.
- A green CI integration run demonstrates the scenarios exercised by the suite; it does not prove all real customer provider integrations, operational fulfilment, webhook lifecycle, or tenant onboarding are live.
- Games is retired/compatibility-only and must not be counted as a tenth active engine.
- PR #12 is 96 commits ahead and 116 behind `main`, with 127 changed paths in the prior inventory and no branch-only paths. It is a large, divergent historical feature branch, not a safe merge unit.

**Disposition after focused review:** Keep PR #12 **FEATURE PATHS PRESENT / RECONCILE ONLY DEMONSTRATED MISSING BEHAVIOR AND TESTS**. Do not merge wholesale. The factory still needs engine-by-engine implementation/acceptance evidence and real provider/owner fulfilment validation before any engine can be marked ready.

## PR #44 — migration reconciliation and customer-journey tests

- Status: open, Draft, unmerged. Branch: `engineering-hardening-followup-2026-11-25`.
- Compare against main: 50 commits ahead / 2 behind; 23 PR changed paths.
- Recursive branch tree: 366 files; 343 blobs identical to main, 16 blobs differ, and 7 paths exist only on the branch.
- The seven branch-only paths are:
  - `migrations/000_neural_factory_core_schema.sql`
  - `migrations/reconcile-ledger.js`
  - `migrations/reconciliation-artifact.json`
  - `test/intake-bot-customer-journey.postgres.integration.test.js`
  - `test/intake-bot-customer-journey.test.js`
  - `test/reconcile-ledger.postgres.integration.test.js`
  - `test/reconcile-ledger.test.js`
- Main already has the read-only `migrations/reconciliation-plan.js` and documents that the live migration runner remains blocked until legacy ledger evidence is resolved. PR #44 adds a write-capable checksum reconciler and a pinned artifact that declares approval. That artifact is not proof that the current live Neon staging ledger/schema still matches the recorded snapshot. The branch's fresh-bootstrap migration also needs independent compatibility review before adoption.
- PR #44 additionally changes `project-release.js` from inline DDL to schema-presence checks; that is directionally consistent with migration-owned schema but must be validated against the current migration manifest and bootstrap path.
- Disposition: **POTENTIALLY VALUABLE, HIGH-RISK / HOLD FOR READ-ONLY REVALIDATION**. Do not run its reconciler, apply the artifact, or merge this PR based only on its embedded approval fields. First re-fetch the exact staging ledger/schema snapshot read-only and independently verify every checksum and bootstrap dependency.

### PR #44 — read-only Neon Staging revalidation (2026-11-26)

### Live target and ledger

Read-only Neon queries were run against project `red-scene-64315357`, branch `br-royal-credit-be4ws4za`, database `neondb`, role `neondb_owner`. The live branch ID matches the artifact pin.

- Database identity returned `neondb`, `neondb_owner`, and branch ID `br-royal-credit-be4ws4za`.
- The live migration ledger contains exactly 16 rows, matching the artifact's expected row count.
- All ten manifest rows listed for checksum adoption already have non-NULL checksums matching the reviewed values. Therefore the artifact's `checksumAdoptions` list currently has zero rows to change; the 2026-11-25 provenance statement that those ten checksums remain NULL is stale.
- The six historical rows remain present with NULL checksums: `000_staging_bootstrap`, `008_customer_bot_transport_mode`, `009_customer_inbox_lease_owner`, `010_customer_webhook_processor`, `20261122_cloudflare_customer_queue_outbox`, and `20261123_cancel_non_cloudflare_outbox`.
- The database currently exposes 25 public base tables. The relevant runtime tables `telegram_bots`, `cloudflare_customer_queue_outbox`, `platform_jobs`, and `client_projects` each contain zero rows.

### Reconciler and runner compatibility

- PR #44's `reconcileLedger` validates ledger versions/checksums and the artifact's self-reported `schema_verified` labels, but it does not independently compare the live table/column/constraint/index catalog against the claimed schema evidence. Its own artifact text says the live snapshot must be re-fetched and revalidated before apply.
- Given the live ledger values, read-only planning would identify no checksum adoptions. Applying the artifact would not resolve the six historical rows; those rows are deliberately preserved.
- PR #44's branch version of `migrations/runner.js` adds an explicit allowlist for those six preserved historical rows. Current `main` does not yet contain that allowlist and rejects every ledger row outside its current migration manifest. The reconciler and runner policy must therefore be reviewed and integrated as one coherent change; the artifact alone does not unblock current main.
- PR #44 also introduces `000_neural_factory_core_schema.sql`, described as a fresh-database bootstrap. The runner does not visibly gate this migration on an empty/fresh database before including it in the approved inventory. It must be assessed against the already-populated 25-table Staging schema before any execution.
- The artifact's embedded approval string is not a substitute for fresh explicit owner authorization in the execution conversation.

**Updated disposition:** PR #44 remains **HIGH-RISK / HOLD**. The live ledger revalidation materially changes the checksum finding: ten checksum adoptions are already complete, and no checksum write is currently indicated. Do not run `reconcileLedger --apply`, do not replay legacy migrations, and do not run the fresh-core bootstrap on Staging. First reconcile the six-row preservation policy with current `main`, validate all relevant live schema invariants read-only, and review the bootstrap/runner interaction. No database rows or schema were changed by this audit.

## PR #47 — current release authorization for customer webhooks

- Status: open, unmerged; 5 commits, 2 changed paths.
- Its patch adds a current approved-spec / approved-release / deployment-authorization predicate and requires an encrypted token before a webhook update can be claimed. It adds a fail-closed regression test.
- Current main already performs periodic release-authorization checks for polling customer bots, but the current webhook claim predicate does not contain the same release authorization check. This is a concrete transport-parity/security gap.
- PR #47's recorded workflow run `45734909917` completed successfully with all four required jobs passing.
- Disposition: **CONFIRMED SECURITY GAP; PATCH CANDIDATE**. Keep PR #47 open and review its SQL predicate against the current release schema and webhook lifecycle before any merge. Passing CI is not merge approval.

## PR #47 — deeper release-authorization review (2026-11-26)

### Predicate-to-lifecycle consistency

- The added `project.status = 'spec_approved'` condition matches the current release-candidate creation gate in `project-release.js`, which locks the project row and requires that same status before creating a release candidate.
- The current authorization path in `project-release.js` only inserts a deployment authorization after the release candidate reaches `approved` (customer and manager decisions). The PR's join to an approved release candidate and an `authorized` deployment-authorization row is consistent with that lifecycle.
- The `spec.version = MAX(approved spec version)` check binds the bot to the latest approved specification rather than accepting an authorization for an older approved spec. This is fail-closed if a newer approved spec supersedes the release.
- The current `ai-deployer.js` explicitly keeps actual deployment disabled (`deployProject()` throws); the inspected current release-creation path retains `spec_approved`. Therefore, the feared transition to a different deployed project status is not demonstrated by the current implementation. Keep this as a lifecycle regression test requirement if deployment states are later introduced.

### Remaining evidence gap

- PR #47 head `8864bf9b1196979851c30a6319232b9860aa285c` has workflow run `45734909917` (run #853) completed successfully; the four required jobs passed in the previously inspected run record.
- The added regression test verifies SQL fragments and simulates a zero-row claim with a stub pool. It does not execute the new predicate against PostgreSQL or prove concurrent release/spec changes and webhook claim behavior under real database constraints.
- The current authorization table defines only `status = 'authorized'` and an immutability trigger; there is no ordinary revocation state or update path in the inspected schema. The predicate enforces the existing immutable-authorization model, not revocation semantics.

**Disposition after deeper review:** The project-status and latest-approved-spec conditions are consistent with the current release-candidate lifecycle; no evidence currently supports rejecting the patch for requiring `spec_approved`. PR #47 remains a strong security patch candidate, but require a PostgreSQL-backed integration test covering: no authorization, mismatched client/project ownership, stale spec/release, missing encrypted token, and a valid authorized webhook claim. Do not merge without that evidence and explicit owner approval.

## Cross-PR findings

1. PRs #10 and #11 overlap substantially in runtime, customer-bot worker, intake, AI-job, migration and test files. Treat them as one reconciliation cluster, not two sequential merges.
2. PR #12 overlaps the same worker/customer-bot/migration foundation and a broad set of product-engine files. Current main has all its paths, but 77 branch-tree blobs differ; path parity must not be confused with behavioral parity.
3. PR #44 is the only compared branch with seven branch-only paths. Those paths are migration reconciliation, fresh bootstrap, and customer-journey/reconciliation tests; they need targeted review rather than an automatic merge.
4. PR #47 identifies a specific missing release-authorization predicate on the webhook transport while polling has an authorization check. This is the clearest actionable code gap found in this pass.
5. No conclusion is made that customer Telegram E2E is fully operational. Static code presence and unit/CI results do not prove a live Telegram customer journey.

## Phase 2 gap matrix — current evidence

| Area | Current main evidence | Finding | Disposition |
|---|---|---|---|
| Worker composition | `worker.js` composes queue, Telegram update, project AI and product-engine runtime | Present | Verified by source inspection |
| Customer bot ownership / fencing | `bot-runtime.js`, `customer-bot-worker.js` | Present in current main; old branch content diverged | Reconcile selected deltas only |
| Durable AI jobs / retries | `project-ai-worker.js`, `project-ai-jobs.js` | Present in current main | Reconcile selected deltas only |
| Customer intake / approval | `intake-bot.js`, project DB/clarification modules | Present in code; live Telegram E2E remains unproven | Requires E2E proof |
| Product engine catalog | registry + engine/workflow modules | Nine active engines; Games disabled | Present; verify contracts through tests |
| Webhook release authorization | `telegram-update-handler.js` current claim predicate | Missing parity with polling authorization | PR #47 candidate |
| Migration reconciliation | read-only planner and fail-closed runner | Write-capable reconciler is branch-only | Hold for live read-only evidence |
| Fresh database bootstrap | no `000_neural_factory_core_schema.sql` on main | Branch-only candidate | Review migration ordering and fresh-install path |
| Customer-journey integration test | no PR #44 journey test on main | Branch-only candidate | Review and run in isolated CI only |

## Phase 2 remaining exit criteria

- Review the exact behavioral deltas in the overlapping PR #10/#11/#12 files and record a per-feature disposition.
- Review PR #47's release authorization SQL and its relationship to both webhook and polling transports.
- Revalidate PR #44's staging assumptions using a fresh read-only Neon snapshot; do not execute its apply path.
- Review the seven PR #44 branch-only files for migration ordering, checksum manifest impact, and isolated test coverage.
- Produce a final gap matrix that distinguishes code presence, unit/integration evidence, and live E2E evidence.
- Keep Phase 2 IN_PROGRESS until all items above have explicit evidence and no unresolved critical conflict.

## Safety and merge state

- No PR was merged.
- No branch was deleted.
- No source code was modified in this comparison pass.
- No database, migration, Cloudflare, secret, webhook, or deployment setting was changed.
- PR #46 remains the documentation PR for this tracker and is still open/Draft/unmerged.


## Follow-up verification — PR #44 bootstrap ordering and PR #46 CI (2026-11-26)

### PR #44 — confirmed fresh-bootstrap execution hazard

A second read-only pass compared the live Staging migration ledger with the exact PR #44 runner and bootstrap SQL:

- The live ledger contains 16 versions. It includes `001_foundation_database` through `007_platform_bot_inbox` and the later runtime/transport versions, but it does **not** contain `000_neural_factory_core_schema`.
- The same live database already has 25 public application tables and 348 catalog entries across public constraints and indexes (the earlier catalog query was capped at 100 displayed rows; a separate grouped query returned complete per-table counts).
- PR #44's approved migration inventory includes `000_neural_factory_core_schema.sql`. The runner sorts/applies approved files and only creates a new ledger when no ledger table exists. When an existing ledger is present, it checks for the checksum column; it does not require the database to be empty before applying an unrecorded `000_` migration.
- The bootstrap SQL is not a harmless empty-database-only create script: it also issues `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, alters existing project/AI tables, creates indexes and triggers, and runs `UPDATE project_ai_jobs SET started_at = created_at WHERE status = 'running' AND started_at IS NULL`.
- Consequently, if the PR #44 runner were run against the currently observed Staging ledger, the absent `000_neural_factory_core_schema` version is eligible for execution against an already-populated schema. Its description as a fresh-database bootstrap is not enforced by a runtime guard.

**Updated disposition:** This is a concrete migration-ordering / target-safety blocker, not merely an item for general compatibility review. Do not run the PR #44 runner or bootstrap on the existing Staging branch. Before reconsideration, require an explicit fresh-database precondition enforced in code (not comments), plus isolated fresh-database tests and a populated-Staging refusal test. The live ledger and schema were only read; no migration was executed.

### PR #47 — latest status confirmation

- PR #47 remains open and unmerged at head `8864bf9b1196979851c30a6319232b9860aa285c`.
- Its workflow run #853 (`45734909917`) is completed successfully. The reviewed patch still lacks a PostgreSQL-backed test of the authorization predicate; the added stub test does not close that gap.

### PR #46 — documentation CI confirmation

- PR #46 remains open, Draft, and unmerged at head `1b66d21508af9b6ccba6109dd7f31b681e2c310d`.
- Workflow run #888 (`45749080656`) is associated with that exact head and completed successfully.
- The run's four jobs passed: `database-migration`, `ai-quality (22)`, `ai-quality (24)`, and `sandbox-integration`.
- This verifies the documentation PR's current CI head; it does not approve merging it or establish production readiness.



## Follow-up verification — Phase 2 focused audit and fresh Staging read-only snapshot (2026-11-26)

### Destination PRs #10, #11, and #12 — behavioral disposition

- Refreshed GitHub metadata: #10, #11, and #12 remain open, Draft, and unmerged on their previously reviewed branches; #10 has 18 changed paths, #11 has 33, and #12 has 127. Their prior ahead/behind and recursive-tree evidence remains the comparison baseline against main SHA 5f6855050bca2f8009ca99d6f469cb875f819071.
- #10 (factory-unification-2026-11-24): current main already owns bot/client/project authorization, monotonic lease-generation claims, worker/generation/heartbeat-fenced status writes, serialized per-bot operations, manager-stop fencing, and AI job/attempt stale-result protection. No branch-only paths were found. Disposition remains **SUPERSEDED / RECONCILE SELECTED DELTAS ONLY**. The remaining proof gap is multi-process PostgreSQL race coverage for claim-vs-claim, stale-generation writes, stop-vs-reclaim, and AI completion-vs-recovery; do not import its older migration runner or manifest.
- #11 (durable-project-ai-worker-unification-2026-11-24): current main already wires the durable ANALYST/DESIGNER worker, bounded retry cycles, heartbeat/recovery, current-spec checks, persisted clarification answers, update-id idempotency, and re-analysis. The actual behavioral gaps remain failed clarification delivery recovery (the row becomes delivery_failed, while customer lookup selects only pending) and best-effort admin notifications that have no durable retry/outbox. No branch-only paths were found. Disposition remains **SUPERSEDED / RECONCILE SELECTED DELTAS ONLY**; the missing delivery/outbox behaviors should be specified and tested separately rather than merging the branch.
- #12 (product-engine-kernel-unification-2026-11-24): current main has the kernel, registry, conversations, PostgreSQL outbox/result-notification workers, Telegram authorizers/runtime, workflow handlers, capability registry, and all nine active engine definitions. Games remains disabled. All nine engine definitions still report implementationStatus: contract_only; the readiness predicate requires implemented status, acceptance evidence, zero unresolved integrations, and ready adapters. Disposition remains **FEATURE PATHS PRESENT / RECONCILE ONLY DEMONSTRATED MISSING BEHAVIOR**. Contract/workflow presence is not production acceptance.

### PR #47 authorization gap — superseding evidence from PR #51

- PR #47's two-file patch adds the current approved-spec / approved-release / deployment-authorization predicate to webhook claiming, but its original regression test only used a stub pool.
- PR #51 now carries the webhook predicate together with complete AES-256-GCM token-field guards and PostgreSQL-backed webhook and polling integration tests. Its webhook PostgreSQL test exercises valid authorization, missing authorization, ownership mismatch, stale approved spec, non-approved release, non-approved project, tampered authentication tag, and incomplete token material using a per-test schema on the disposable CI PostgreSQL service.
- PR #51 head 94bdf8096ea3ef40d83fff55af23243ada5ff7f6 was rechecked: Push run 45769404112 and PR run 45769410571 both completed successfully; all four required jobs passed in both runs. PR #51 remains open, Draft, and unmerged. This closes the previously identified test-evidence gap for the authorization predicate on that PR branch, not the mainline integration gap; no merge is authorized.
- The production authorization table is immutable and currently permits only authorized; the integration fixture's synthetic revoked value verifies fail-closed predicate behavior but does not establish a production revocation workflow.

### PR #44 — fresh read-only Staging revalidation and seven-file review

- Reconnected read-only to Neon project red-scene-64315357, Staging branch br-royal-credit-be4ws4za, database neondb, as neondb_owner. Database identity matched the pinned target.
- Live schema_migrations contains exactly 16 rows. All ten manifest rows named in the artifact already have the exact reviewed SHA-256 checksums; no checksum adoption is indicated by the current snapshot. The six preserved historical rows remain present with NULL checksums: 000_staging_bootstrap, 008_customer_bot_transport_mode, 009_customer_inbox_lease_owner, 010_customer_webhook_processor, 20261122_cloudflare_customer_queue_outbox, and 20261123_cancel_non_cloudflare_outbox.
- The live database currently has 25 public base tables. Relevant runtime tables and release/authorization columns are present. These observations were obtained using SELECT/catalog reads only; no row, schema, role, or migration was changed.
- Reviewed all seven PR #44 branch-only files: the fresh-core bootstrap SQL, checksum reconciler, pinned artifact, two reconciliation tests, and two customer-journey tests. The reconciler validates ledger versions/checksums and self-reported artifact evidence but does not independently verify the live table/column/constraint/index catalog against the artifact's schema_verified labels.
- **Confirmed blocker:** PR #44's runner includes 000_neural_factory_core_schema.sql in its approved migration inventory and has no runtime guard requiring an empty database before executing it. That SQL does more than create missing tables: it alters existing tables and updates existing project_ai_jobs rows. The current Staging branch already has an existing 16-row ledger and 25 application tables, while the 000_neural_factory_core_schema ledger version is absent. Therefore this migration is eligible to execute against the populated Staging schema if the PR runner is invoked there. **Do not run the PR #44 runner, reconciler apply mode, or bootstrap against this Staging branch.**
- The PR #44 CI workflow does use two disposable local PostgreSQL services for fresh and populated-schema tests. However, the reconciliation integration test itself drops public.schema_migrations in teardown and trusts RECONCILIATION_TEST_DATABASE_URL; retain a hard target guard in the test so accidental invocation against a shared database is refused, not merely a CI convention.
- Required disposition before reconsidering #44: enforce a fresh-database precondition in executable code before any bootstrap DDL; add a populated-Staging refusal test; independently validate live schema invariants rather than trusting artifact labels; preserve all six historical rows without replay; and hard-guard destructive integration-test targets.

### Updated Phase 2 gap matrix

| Area | Evidence now available | Disposition |
|---|---|---|
| #10 ownership/runtime | Mainline mechanisms present; no branch-only paths; cross-process PostgreSQL race proof remains | Reconcile selected tests/deltas only; no wholesale merge |
| #11 durable AI/intake | Mainline worker and persisted clarification lifecycle present; failed-delivery recovery and durable admin notification outbox absent | Record as concrete behavioral gaps |
| #12 engines/kernel | Kernel and nine contracts present; all nine remain contract_only; Games disabled | No wholesale port; engine acceptance remains open |
| Webhook release authorization | PR #51 contains SQL guard plus PostgreSQL integration coverage; CI green on exact head | Candidate branch evidence only; not in main |
| PR #44 ledger | 16 rows; ten checksums already match; six NULL historical rows preserved | No checksum write currently indicated |
| PR #44 bootstrap | Missing 000_neural_factory_core_schema row on a populated 25-table database; runner lacks empty-target guard | **HIGH RISK / HOLD** |
| Customer Telegram journey | PostgreSQL-backed simulated journey exists; actual live Telegram customer E2E not demonstrated | Live Staging E2E still required |
| Engine production readiness | Nine active engine contracts all contract_only | Not production-ready |

### Phase 2 status and safety

- The focused comparisons and fresh read-only Staging revalidation above are now recorded. Phase 2 remains **IN_PROGRESS** because the consolidated feature-level inventory still has unresolved behavioral/security/reliability gaps that require explicit dispositions and a complete final read-back before the phase gate can close.
- No PR was merged, no source-code branch was modified, no database writes or migrations were performed, and no Cloudflare, secret, webhook, or deployment settings were changed.
