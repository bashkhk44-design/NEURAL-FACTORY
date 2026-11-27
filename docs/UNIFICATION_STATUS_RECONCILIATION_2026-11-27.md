# Unification status reconciliation — 2026-11-27 (fresh read-back)

## Purpose and authority

This is a current-state reconciliation for the single approved repository, `bashkhk44-design/NEURAL-FACTORY`. It supersedes the earlier status statements in this file where they conflict with the fresh GitHub read-backs below. It does not supersede dated historical audit records.

- Observed default branch: `main`
- Observed `main` SHA: `cd11759d31e6ed9cc2bc157bcb66c64e1dee5c68`
- GitHub branch protection read-back: `protected: true`
- Repository consolidation decision: all new development, fixes, tests, and PRs belong in this repository only. `BOSS-WHATSAPP-BOT` remains a historical reference; no changes were made there.

## Fresh CI evidence

### PR #68 — Phase 0 evidence refresh

- Head: `3de711ab07e365eb171183aadfd888ab21b0b0e1`
- Workflow run: [46001786808](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46001786808)
- Result: `success`; all four jobs succeeded.
- The database-migration job completed its 54 numbered integration steps. The completed sequence includes the nine Telegram engine intake paths, payment settlement linked atomically to the Store order, tenant authorization, owner-approval bridge and real Telegram callback, top-up records, and final schema/constraints/preserved-row verification.

This is strong automated evidence for the exercised staging/test workflows. It does **not** by itself establish that Phase 0 has been formally closed, that every real external provider is integrated, or that any engine is production-ready.

### PR #69 — this reconciliation document

- Head at the CI read-back: `c1ee27e5ae132a3e59476756ded7e8986d903a70`
- Workflow run: [46002068360](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46002068360)
- Result: `success`; all four jobs succeeded.

Both PRs remain open, Draft, and unmerged. No merge is performed by this reconciliation.

## Phase status

- **Phase 0 — common foundation:** extensive automated coverage is evidenced by PR #68 run 46001786808. Formal closure is **not asserted** here. The closure decision still requires an explicit checklist-to-evidence reconciliation and read-back of every required common-foundation gate.
- **Phase 1 — repository and baseline controls:** historical tracker status is VERIFIED. This pass did not rerun or independently re-certify its historical gate.
- **Phase 2 — repository/feature unification:** remains **IN_PROGRESS**. The comparison report in PR #46 is based on the older `5f685505...` baseline and contains stale gap statements. It must be reconciled to current `main`; do not mark Phase 2 complete.
- Later phases remain pending their documented entry gates. Do not start engine implementation until Phase 0 is formally closed.

## Nine-engine readiness

The nine active engines remain `contract_only`, with `acceptanceEvidence=[]` and `ready=false`:

1. media
2. topups
3. store
4. restaurant
5. booking
6. services
7. support
8. payments
9. custom

Games remains retired/compatibility-only, not a tenth active engine.

For each engine, the transition to implementation requires a real engine service and adapter, persistence and tenant/owner authorization, Telegram intake and lifecycle, idempotency and failure/recovery behavior, focused unit/contract/PostgreSQL integration tests, negative authorization tests, and explicit acceptance evidence. Provider-dependent engines additionally require verified sandbox/provider behavior and reconciliation evidence. Passing shared workflow tests or declaring a contract does not satisfy this per-engine gate. Readiness must remain false until the readiness evaluator's requirements and engine-specific acceptance evidence are met.

## Open PR inventory — disposition from this review

The repository had 26 open PRs in the listing reviewed. The following is a triage snapshot, not approval to merge. “CI” refers to the latest workflow runs found for the inspected PR head SHA; absence means no PR-triggered run was found for that head in the available workflow-run lookup.

| PR | Purpose / area | CI read-back | Current disposition |
|---|---|---|---|
| #69 | Current unification status reconciliation | Run 46002068360: success, 4/4 | Keep as documentation review; this file is refreshed here |
| #68 | Phase 0 evidence refresh | Run 46001786808: success, 4/4 | Review evidence; formal Phase 0 closure remains a separate decision |
| #62 | Product-engine record to Telegram bot identity binding | Prior CI success | Do not merge wholesale: migration and readiness-plan blobs already match main; main implementation has botId validation, persistence, audit metadata and projections, though implementation blob differs |
| #54 | Eligible-project pagination and authorization | Prior CI success | Selected-delta candidate only; branch is 8 ahead / 68 behind main; helper and focused pagination tests are absent from main and telegram-master.js differs |
| #51 | AES-GCM polling integration fixtures and tests | Prior CI success | No wholesale merge: inspected webhook, worker, and PostgreSQL integration-test blobs match main |
| #50 | AES-GCM polling guards | CI failed in manager-bot controls integration step | Do not merge; inspected functionality overlaps main and failure requires no rerun unless a specific remaining delta is identified |
| #49 | Webhook credential security | Prior CI success | Inspect only if a concrete non-main delta is identified |
| #48 | AI race / isolated test database safety | Prior CI success | Inspect only if a concrete non-main delta is identified |
| #47 | Customer webhook release authorization | CI failed in PostgreSQL release-authorization integration step | Do not merge wholesale: inspected authorization implementation and integration test files match main via PR #51 branch |
| #46 | Master unification tracker and Phase 2 comparison | Prior CI success | Historical/stale documentation branch; 89 ahead / 70 behind main at earlier compare; do not merge as-is |
| #45 | Migration preflight mode | No PR-triggered run found for current head | High-risk migration stack; retain hold pending read-only code review and explicit authorization |
| #44 | Migration-ledger reconciliation / core schema | No PR-triggered run found for current head | High-risk migration stack; do not execute apply path |
| #25 | Nine-engine implementation/acceptance work | Prior CI success | Historical feature branch; compare feature-by-feature, no wholesale merge |
| #24 | Store owner permissions / admin surface | No PR-triggered run found for current head | Historical feature branch; inspect only for a specific missing behavior |
| #23 | Store order ownership and Telegram confirmation | No PR-triggered run found for current head | Historical feature branch; compare against main's current order/owner flows |
| #22 | Persistent Telegram cart | No PR-triggered run found for current head | Historical feature branch; compare before considering selective recovery |
| #21 | Payment webhook HTTP ingress | No PR-triggered run found for current head | Historical feature branch; compare against current webhook ingress |
| #20 | Payment webhook internal dispatch | No PR-triggered run found for current head | Historical feature branch; compare against current payment dispatch |
| #17 | Store payment completion through Telegram | No PR-triggered run found for current head | Historical feature branch; compare against current atomic settlement flow |
| #16 | Payment settlement linked to Store order | No PR-triggered run found for current head | Historical feature branch; main's PR #68 test evidence includes atomic settlement; inspect for remaining delta |
| #15 | Atomic payment state transitions | No PR-triggered run found for current head | Historical feature branch; compare against current payment invariants |
| #14 | Restaurant menu and order lifecycle | No PR-triggered run found for current head | Historical feature branch; compare against current restaurant lifecycle and Telegram intake |
| #13 | Store catalog and inventory | No PR-triggered run found for current head | Historical feature branch; compare against current store catalog/inventory implementation |
| #12 | Nine-engine registry/contracts | Prior CI success | Historical foundation work; current main remains the source of truth |
| #11 | AI worker and customer clarification flow | Prior CI success | Candidate for targeted gap review; no wholesale merge |
| #10 | Bot ownership, AI task isolation, migration controls | Prior CI success | Candidate for targeted gap review; no wholesale merge |

Old successful CI on a stale/diverged branch is not proof that the current main needs that PR or that the PR can be merged safely. A fresh CI run is required only after a selected delta has been rebased/reimplemented on a new branch from current main and is ready for review.

## Verified overlap and selected deltas

### PR #47 / #51 — webhook release authorization and AES-GCM guards

The following files have identical content on current `main` and the inspected PR #51 branch:

- `telegram-update-handler.js`
- `customer-bot-worker.js`
- `test/telegram-update-handler.postgres.integration.test.js`
- `test/customer-bot-worker-polling-token.postgres.integration.test.js`

The current main implementation includes approved spec/release candidate/deployment authorization checks and encrypted Telegram token field guards. Do not merge these branches wholesale to reintroduce the same files.

### PR #62 — originating bot identity on product-engine records

The migration `migrations/20261127_product_engine_record_bot_binding.sql` and `docs/NINE_ENGINE_PRODUCTION_READINESS_PLAN.md` have identical blobs on main and PR #62. The current main `product-engine-records.js` already includes botId validation, persistence, audit metadata, and projections, although its blob differs from PR #62. The core feature is therefore present on main; only a narrowly identified semantic delta should be considered.

### PR #54 — eligible-project pagination

The current main tree does not contain `eligible-projects.js`, `test/eligible-projects.test.js`, or `test/telegram-master-pagination-authorization.test.js`. `telegram-master.js` differs from PR #54. The PR branch is 8 commits ahead and 68 behind current main. If the behavior is still required, port the helper and focused tests selectively onto a fresh branch from main, then run focused tests and the normal PR CI. Do not merge the stale branch.

### PR #44 / #45 — migration safety

Keep both PRs on hold. Do not execute migration, reconciliation, DDL, DML, or GRANT paths against staging primary or production. Any future review must first establish fresh-database guards, non-destructive ledger behavior, preservation of legacy NULL-checksum rows, owner-role requirements, and staging/production target guards using disposable isolated PostgreSQL only.

## Ordered next actions

1. **Complete Phase 0 evidence reconciliation (documentation/read-only):** map every common-foundation exit criterion in `docs/NINE_ENGINE_PRODUCTION_READINESS_PLAN.md` to an existing test, successful CI step, or read-only verification. Record any missing evidence. Do not promote Phase 0 to closed until every mandatory criterion is proven.
2. **Refresh Phase 2 comparison:** update the comparison/inventory from current main SHA `cd11759...`; mark the #47/#51 and #62 overlaps as already present; keep #54 as the pagination selected-delta candidate; classify #44/#45 as migration safety holds; compare #10–25 feature-by-feature before recovering anything.
3. **Pagination recovery (code, separate PR):** if still desired, port only eligible-project pagination and authorization tests from #54 onto a new branch from current main. Run focused unit/integration tests and CI; do not carry stale commits.
4. **Migration review (read-only):** inspect #44/#45 diffs and runner safeguards. No apply operation until explicit authorization and disposable-DB proof.
5. **Engine implementation:** only after formal Phase 0 closure, select one engine and implement/test it end-to-end before moving to the next.

## Change boundary and safety

This reconciliation changes documentation only. No application code, workflow, database, migration, grant, secret, webhook, Cloudflare configuration, or deployment was changed. No PR was merged. No successful test was rerun. No engine readiness status or phase completion status was promoted.


## Phase 0 common-foundation evidence matrix — read-only review

This matrix maps the nine Phase 0 acceptance items in `docs/NINE_ENGINE_PRODUCTION_READINESS_PLAN.md` to current-main source/tests and the successful PR #68 workflow. It is a code/test evidence review, not a new test execution. Workflow run [46001786808](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46001786808) completed successfully; its `database-migration` job completed all 54 numbered integration steps against disposable PostgreSQL. No previously successful test was rerun for this review.

| Phase 0 criterion | Evidence found on current main | Assessment / remaining proof |
|---|---|---|
| 1. Uniform engine contract: inputs, outputs, errors, states, actions, schema | `product-engine-contract.js`, `product-engine-registry.js`, `product-engine-workflow-handlers.js`; `test/product-engine-nine-engine-acceptance-parity.test.js`, `test/product-engine-adapter-contracts.test.js`, `test/product-engine-workflow-handlers.test.js` | Covered for contract/registry/adapter parity. This proves the shared interface shape, not implementation completeness for any engine. |
| 2. Trusted tenant/project identity and originating bot binding | `product-engine-records.js`; `migrations/20261127_product_engine_record_bot_binding.sql`; `test/product-engine-records.test.js`; `test/engine-schema-invariant-hardening.integration.test.js` | Covered by unit and disposable-PostgreSQL evidence: trusted tenant context, bot ownership binding, and tenant-scoped reads/writes. Preserve the documented nullable bot identity for pre-bot project operations. |
| 3. Explicit lifecycle transitions and transition history | `product-engine-records.js`; `test/product-engine-records.test.js` | Covered for constrained, tenant-scoped, audited transitions, optimistic concurrency, and rollback when audit persistence fails. Engine-specific state machines still require their own acceptance. |
| 4. Idempotency for order/resource/value-changing operations | `product-engine-records.js`, `platform-queue.js`, `product-engine-conversation-repository.js`; `test/product-engine-records.test.js`, `test/platform-queue.integration.test.js`, `test/product-engine-conversation-repository.integration.test.js` | Covered for record creation/replay, key reuse with different payloads, tenant/bot scope, queue deduplication, and conversation update replay. Per-provider financial idempotency remains an engine/provider acceptance requirement. |
| 5. Timeouts, bounded retries, leases, and recoverable dead-letter path | `product-engine-conversation-outbox-worker.js`, `queue-worker.js`, `product-engine-worker-supervisor.js`; `test/product-engine-conversation-outbox-worker.test.js`, `test/product-engine-conversation-repository.integration.test.js`, `test/platform-queue.integration.test.js`, worker lease/heartbeat/recovery tests | Covered for bounded backoff, lease fencing/recovery, retry, and dead-letter behavior in shared queues/outbox. External provider timeout-after-acceptance and reconciliation remain per-engine work. |
| 6. Unified audit, correlation IDs, operational logs, and success/failure metrics | `product-engine-records.js` writes audit events atomically; record tests verify actor and bot metadata and rollback behavior. | **Partially evidenced.** Atomic audit history is proven. This review did not locate a complete, explicit shared correlation-ID propagation and success/failure metrics acceptance test for all nine workflows. Add a focused evidence-backed check or document the existing equivalent before Phase 0 closure. |
| 7. Secrets excluded from logs/Telegram and least-privilege access | AES-256-GCM customer bot token guards in `telegram-update-handler.js` / `customer-bot-worker.js`; `test/telegram-update-handler.postgres.integration.test.js`; `test/customer-bot-worker-polling-token.postgres.integration.test.js`; `test/postgres-ssl.test.js`; `test/worker-startup-validation.test.js`; CI step “Verify Cloudflare staging ingress least-privilege grants” | **Partially evidenced.** Encryption completeness/tamper rejection, TLS defaults, startup key validation, and ingress least-privilege grants are tested. A direct shared test proving secret redaction from every relevant log and Telegram error/notification path was not identified in this pass. |
| 8. Fail-closed readiness gate | `product-engine-readiness.js`; `test/product-engine-readiness.test.js`; `test/product-engine-nine-engine-acceptance-parity.test.js`; `test/product-engine-customer-runtime-gate.integration.test.js` | Covered: missing evidence/dependencies blocks readiness, and all nine contract-only engines are rejected before customer database access. This is intentionally not an engine-ready signal. |
| 9. Shared tenant isolation, duplicate, concurrency, provider-failure, and retry tests | `test/product-engine-records.test.js`, `test/platform-queue.integration.test.js`, `test/product-engine-conversation-repository.integration.test.js`, `test/product-engine-conversation-outbox-worker.test.js`, queue lease/recovery and engine Telegram authorization tests; CI steps include concurrent distributed bot claims, tenant authorization, and final schema/constraint verification | **Partially evidenced.** Tenant scope, duplicate delivery, concurrent claims, lease loss/recovery, and retry paths have evidence. A single common acceptance matrix covering provider outage/failure semantics uniformly across all nine real provider adapters does not exist; that belongs to the engine-specific acceptance gates and must not be inferred from shared queue tests. |

### Phase 0 disposition

- The #68 CI run provides strong, fresh automated evidence for the shared PostgreSQL foundation and exercised Telegram workflows.
- Criteria 1–5 and 8 have identifiable source/test coverage; criteria 6 and 7 still need explicit evidence for correlation/metrics and secret redaction; criterion 9 is covered for shared queue/tenant primitives but not for all provider-specific failure semantics.
- The missing items above are evidence gaps, not proof that the implementation is absent. They must be checked against source and tests before adding any new code.
- **Phase 0 remains NOT FORMALLY CLOSED.** Do not promote engine statuses, start the first engine implementation, or repeat the successful #68 suite merely to refresh its green status.
- Next safe action: inspect existing logging/notification and correlation/metrics paths read-only; if equivalent tests already exist, cite them. Only if a concrete gap remains, propose a narrowly scoped test/documentation change on this PR branch and run the relevant new test plus CI.

