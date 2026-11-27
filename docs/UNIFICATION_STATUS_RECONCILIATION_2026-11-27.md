# NEURAL-FACTORY — live Phase 0 and consolidation reconciliation

Updated: 2026-11-28
Repository: `bashkhk44-design/NEURAL-FACTORY`
Authoritative integration branch: `main`
Reviewed main commit: `cbb4be7c5b048f8c95ba07e30e390d1a618bab88`

## Current main and CI evidence

- The reviewed main commit is `cbb4be7c5b048f8c95ba07e30e390d1a618bab88`. Its commit diff is documentation-only: it adds this reconciliation snapshot.
- GitHub's commit-workflow-run query returned no workflow runs for this SHA, and the combined commit status returned no statuses. Therefore this commit does **not** have verified four-check CI evidence from the available GitHub records. No run was observed in progress. Do not infer success from prior commits.
- PR #74 is merged; its documentation reconciliation is already in main. Do not reopen or repeat it.
- PRs #75–#78 remain merged history; their prior CI evidence is recorded in GitHub Actions and their code must not be reimplemented.

## Open PR disposition — refreshed against current main

| PR | Current head | Base | Divergence / current CI | Disposition |
|---|---|---|---|---|
| #44 | `1c275b9b6ceafe22b3e1a366116a40452d5806b3` | `main` (base SHA `5f6855050bca2f8009ca99d6f469cb875f819071`) | 50 commits ahead / 81 behind current main; no workflow runs or combined statuses found for this head | HOLD; do not merge or execute migration/reconciliation apply paths |
| #45 | `c017816ccc6d1c3cb75593df7916b291705e06c4` | PR #44 branch | 30 commits ahead of #44; no workflow runs or combined statuses found for this head | HOLD; stacked dependency; assess only after #44 migration chain and fresh-target guard are resolved |
| #46 | `f94a3fd044c9caac53fa4282bff33593fba6de84` | `main` (base SHA `5f6855050bca2f8009ca99d6f469cb875f819071`) | 89 ahead / 79 behind; latest-head run `45771507776` completed with all four required jobs successful | Documentation-only content, but stale base and historical inventory require reconciliation/rebase before any merge |

### PR #44 — migration safety

- The PR changes 23 files, including the ordered migration runner, a new `000_neural_factory_core_schema.sql`, DB startup verification, a reconciliation planner/executor, and PostgreSQL tests.
- Its current branch is substantially behind main. The branch's own description cites an older CI head; that run is not evidence for current head `1c275b9...`.
- The migration chain includes a new core bootstrap before foundation, restoration of historical Games migration checksums, a new migration reconciliation artifact, and changes that remove runtime DDL from application startup. These changes affect schema bootstrap and legacy upgrade behavior and require full ordered-chain review.
- PR #45 adds a populated-schema refusal guard to the core bootstrap on its stacked branch. That guard is not present in #44's standalone branch head; do not treat #44 alone as protected by #45.
- A prior read-only snapshot recorded an existing Staging schema and populated migration ledger. No migration runner, reconciliation executor, bootstrap, DDL, DML, grant, or Neon write was run during this review.

### PR #45 — read-only preflight

- It is stacked on #44, not on current main. Its current head changes the migration runner, bootstrap SQL, package scripts, workflow, and deployment-preflight integration tests.
- It adds `db:migrate:preflight` / `--preflight-only` and the explicit fresh-target guard. Its stated intent is SELECT-only ledger and schema inspection, with no advisory lock, DDL, migration execution, or ledger write.
- Current head has no associated workflow run/status in the available records. It is not approved for Staging use until code-path review and CI on the exact current head are complete.
- Keep #44 and #45 unmerged until the full migration inventory, checksum manifest, order, bootstrap preconditions, preserved historical rows, and all test target guards are reviewed together against current main.

### PR #46 — master tracker

- Its latest diff contains three documentation files only: the Phase 2 comparison report, master tracker, and repository inventory.
- Latest-head run `45771507776` completed successfully: `database-migration`, `ai-quality (22)`, `ai-quality (24)`, and `sandbox-integration` all succeeded. The disposable PostgreSQL job completed 51 numbered steps. This is test evidence for that PR head, not approval to merge.
- The PR branch is 79 commits behind current main and its body/inventory contains historical snapshots. Update its claims and inventory against current main, then rerun all four checks on the resulting head. Do not merge the stale head as-is.

## Phase 0 — shared foundation

**Status: NOT FORMALLY CLOSED.** Existing queue/outbox, lease fencing, retry/recovery, tenant authorization, token encryption, and disposable-PostgreSQL integration tests are useful evidence but do not satisfy all exit criteria.

### Verified existing evidence

- Queue and job idempotency: `platform-queue.js`, `queue-worker.js`, Telegram update receipt/claim paths.
- Durable product-engine conversation sessions, update receipts, outbox and result notifications: `product-engine-conversation-repository.js` and related workers.
- Tenant scope and authorization checks are present in Telegram and product-engine paths.
- CI already exercises PostgreSQL-backed shared queue, intake, outbox, notifications, tenant authorization, and several engine-specific flows. These tests use disposable CI PostgreSQL, not shared Neon.

### Confirmed remaining gaps from current-main source inspection

1. **Correlation IDs:** no explicit end-to-end `correlationId` contract was found in the inspected queue, Telegram handler, conversation repository, or outbox worker. Existing update/job/session/outbox IDs are not a substitute for a shared trace identifier. Required test: inbound Telegram update → conversation/session → outbox → queue/worker → result notification.
2. **Metrics:** no shared tested metrics interface for success, failure, retry, attempt duration, and lease-lost outcomes was verified. Add an injectable interface with deterministic tests; do not present process-local counters as globally aggregated metrics.
3. **Error-sink audit:** source inspection confirms remaining raw error paths:
   - `bot-runtime.js` writes `error.message` to logs and stores it as `lastErrorMessage`, later exposed through the runtime snapshot.
   - `ai-router.js` logs raw provider error messages and includes them in the aggregate thrown error.
   - `deployment-preflight-worker.js` logs raw startup and shutdown error messages.
   These are confirmed findings, not a complete repository-wide audit. Preserve error codes and retry control flow while replacing untrusted provider/DB text in logs and durable fields with fixed safe summaries.
4. **Timeout after acceptance:** shared queue retry and lease fencing are present, but provider-specific timeout-after-acceptance and reconciliation evidence has not been established. Need deterministic tests for accepted-but-response-lost, lookup/reconciliation, duplicate prevention, and crash recovery.
5. **PostgreSQL CI:** disposable PostgreSQL coverage exists and is valuable. Add or extend tests specifically for correlation propagation, metrics, timeout-after-acceptance, and exactly-once effects under retries; a green migration suite alone does not close these requirements.

Phase 0 exit gate remains blocked until all five areas above have code-level tests and evidence, followed by all four required CI checks on the final PR head.

## Nine-engine readiness

The active order remains: Media, Topups, Store, Restaurant, Booking, Services, Support, Payments, Custom.

No engine is promoted by this reconciliation. All nine remain `contract_only`, `acceptanceEvidence=[]`, and `ready=false` until each has its own full acceptance evidence: intake persistence, tenant/owner authorization, customer and owner approval flow, bot binding and `getMe` validation, operation result persistence, idempotency, retries/recovery, and independent engine acceptance tests. External provider sandbox acceptance is required where the engine depends on one. Games remains retired/compatibility-only.

## Safety and execution record

- No Neon or Staging writes were performed.
- No migrations were applied to shared or production databases.
- No production deployment, real Telegram operation, secret rotation, or Cloudflare configuration change was performed.
- No merged PR was reopened or reimplemented.
- Keep #44/#45 on read-only hold; do not merge #46 until updated against current main and its new head passes all four required checks.
