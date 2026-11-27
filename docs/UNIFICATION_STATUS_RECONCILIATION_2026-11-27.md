# NEURAL-FACTORY — current repository reconciliation

Updated: 2026-11-27  
Repository: `bashkhk44-design/NEURAL-FACTORY`  
Authoritative integration branch: `main`

## Verified repository state

- Current `main` SHA at this review: `6ac94e6af4fc463fa7859f441b60420b70a2e542`.
- The approved repository is the only target for new work. The former `BOSS-WHATSAPP-BOT` repository is historical reference only.
- Confirmed merged PRs in this workstream: #68, #71, #72, and #73. Their prior successful CI evidence is retained in the GitHub Actions history.
- PR #25 is **closed, not merged**. It was a 239-commit stacked branch based on the old PR #24 head. It is not part of main and must not be described as open or merged. Its old head is not a valid current-main validation.
- Current open PR inventory, read directly from GitHub on 2026-11-27 after opening the runtime-monitor hardening PR: **#44, #45, #46, #74**.
  - #44: migration-ledger/core-schema historical branch; hold for read-only safety review.
  - #45: read-only migration preflight, stacked on #44; hold until its dependency is reviewed. Do not run apply paths.
  - #46: historical master tracker; base/head are stale relative to current main. Do not merge as-is.
  - #74: this documentation refresh, based on current main SHA above.
  - #75: customer-bot/project-AI/queue worker error redaction; current head is `576385f126a34a2fb09dda5f030983ed5edb9282`; latest CI run #46029984951 is in progress after fixing four stale raw-message assertions.\n  - #76: runtime-monitor and result-notification worker error redaction; current head is `038c9f316836c5f8a75ef6a3aee3fcf554c32ebb`; latest CI run #46030876460 is in progress.
- The PR #74 document branch's prior head `95ffa292b5b1ce9d2d3facca94318dbd884b1dcc` had all four CI jobs successful in run [46017798518](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46017798518). This new documentation commit requires its own CI before merge.

## Phase status

| Phase | Verified status |
|---|---|
| Phase 0 — shared foundation | **NOT FORMALLY CLOSED**. Shared contracts, queue/outbox, lease/retry, tenant authorization, AES-GCM token handling, and disposable-PostgreSQL integration coverage exist. Remaining observability/redaction evidence is listed below. |
| Phase 1 — repository baseline | Historical tracker marked VERIFIED; this pass does not re-certify every historical gate. |
| Phase 2 — consolidation | **IN PROGRESS**. Old stacked PRs have been compared against current main; only current-main-based changes with concrete missing behavior should be merged. |
| Engine implementation | Not cleared to begin until Phase 0 is formally closed. |

## Nine-engine readiness

The current readiness contract remains fail-closed. The nine active engines are still classified `contract_only`, with `acceptanceEvidence=[]` and `ready=false`:

1. Media
2. Topups
3. Store
4. Restaurant
5. Booking
6. Services
7. Support
8. Payments
9. Custom

Games is retired/compatibility-only. Shared intake or contract parity tests do not establish a particular engine's full acceptance. Each engine needs its own end-to-end lifecycle evidence, including persistence, tenant/owner authorization, Telegram flow, idempotency, retries/recovery, and provider sandbox evidence where applicable.

## Confirmed shared integration evidence

PR #68's disposable PostgreSQL CI run [46001786808](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46001786808) completed all four jobs, including its 54 numbered database integration steps. The sequence exercised the shared Telegram engine intake paths, tenant authorization, owner approval callback, Store-linked atomic payment settlement, top-up records, and final schema/constraint/preserved-row checks.

This is automated integration evidence for those exercised test paths only. It does not establish live external provider connectivity, production readiness, or nine-engine acceptance.

PR #72 and PR #73 were also merged after all four CI jobs succeeded on their respective heads:
- PR #72: concurrent AI worker claim test and disposable-PostgreSQL-only test guard.
- PR #73: customer Telegram error logging and durable webhook error redaction.

## Phase 0 evidence and remaining gaps

### Already evidenced in current main

- Engine contract/registry and fail-closed readiness: `product-engine-contract.js`, `product-engine-registry.js`, `product-engine-readiness.js`, and their focused tests.
- Tenant-scoped records, originating bot binding, audit metadata, and state transitions: `product-engine-records.js` and its PostgreSQL/unit tests.
- Telegram update idempotency: unique bot/update identity and receipt paths in `platform-queue.js`, `telegram-update-handler.js`, and `product-engine-conversation-repository.js`.
- Queue/outbox lease, retries, fencing, and recovery: `queue-worker.js`, `platform-queue.js`, `product-engine-conversation-outbox-worker.js`, and integration tests.
- AES-256-GCM token handling and tamper rejection: customer-bot and Telegram update paths with PostgreSQL integration tests.
- PR #71/#73/#75/#76 redaction coverage: shared worker/outbox, customer bot, project-AI worker, queue worker, runtime monitor, result notification lease renewal, and Telegram webhook failure summaries are fixed/sanitized in the merged paths. A fresh repository-wide error-sink audit is still required before claiming complete global redaction.

### Still open — concrete evidence gaps

1. **Correlation IDs:** a repository-wide source-tree read-back found no explicit `correlationId` or `traceId` propagation contract. Telegram `update_id`, job IDs, record IDs, conversation IDs, and outbox IDs exist, but those separate identifiers are not yet a shared end-to-end correlation context. Add a test that follows one inbound Telegram update through conversation/outbox, queue job, worker, and result notification.
2. **Operational metrics:** `runtime-monitor.js` reports health and issue counts, but no shared success/failure/retry counters or latency/attempt metrics acceptance contract was found. Add a small metrics interface and deterministic tests before claiming this criterion complete.
3. **Remaining raw error sinks:** PR #75 and #76 closed the specific worker/monitor sinks verified in this review. A fresh repository-wide source audit after both merges is still required; do not infer global redaction from focused tests. The platform queue failure persistence path was inspected and `failPlatformJob` persists the fixed summary `Job execution failed`, not raw `error.message`. Continue checking expired-job recovery and all other error/persistence paths.
   - `runtime-monitor.js`: remediation-decision, health-check, shutdown, and startup error logs used raw error text before PR #76; those paths are covered by PR #76's safe-summary changes and regression tests.
   - `platform-queue.js`: `failPlatformJob` persists the fixed summary `Job execution failed`; this is not a raw-error sink. Continue auditing other paths, including expired-job recovery, before claiming repository-wide redaction.
   - Other worker/error paths must be searched again after PR #75 merges; do not infer global redaction from the current focused tests.
4. **Provider-level recovery:** shared retries and lease fencing are covered, but provider timeout-after-acceptance and reconciliation are engine-specific acceptance requirements, not yet proven uniformly.

Phase 0 remains **NOT FORMALLY CLOSED** until correlation IDs, operational metrics, a complete post-merge error-sink audit, and provider-level recovery evidence are completed and recorded.

## PR #75 failure analysis and completed validation

The earlier PR #75 run [46017689035](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46017689035) failed in the `database-migration` job at “Exercise distributed manager bot controls.” PostgreSQL startup, migrations, and schema setup completed; the failing assertions were four integration checks that still expected raw error messages (restart failure, unhealthy restart, lease changed, and another live worker). PR #75 intentionally replaces those persisted details with the fixed safe summary `Manager command failed`.

The four stale assertions were updated in `test/customer-bot-worker-control.integration.test.js` to assert the safe summary. No migration, database guard, lease-fencing behavior, or production configuration was weakened.

- Fix commit: `576385f126a34a2fb09dda5f030983ed5edb9282`.
- Latest CI: [46029984951](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46029984951); all four required jobs completed successfully (Node 22, Node 24, sandbox integration, database migration).

## Merge and safety rules

- PR #75 is merged as `3525e437adf2312eeb0ec739f68c96a0a1d29cfe` after all four required CI jobs passed.
- PR #76 is merged as `6ac94e6af4fc463fa7859f441b60420b70a2e542` after all four required CI jobs passed. PR #74 is this documentation update and must pass its own latest-head CI before merge.
- Keep #44/#45 on read-only hold. No migration apply, DDL/DML, grants, or shared/production database changes are authorized by this document.
- Do not merge #46 or closed historical branches wholesale.
- Do not promote any engine readiness state based on shared tests.
- No production deployment, live Telegram action, secret rotation, or Cloudflare/Neon configuration change was performed in this review.
\n\n### Follow-up update — runtime monitor redaction\n\nPR #76 was opened from current main to close raw error logging in `runtime-monitor.js` (remediation decision, health polling, startup, and shutdown) and the result-notification worker's lease-renewal failure log. It adds fixed safe summaries and regression tests for provider-controlled secret-bearing errors. The monitor remains read-only by default; auto-remediation still requires explicit opt-in. PR #76 merged as `6ac94e6af4fc463fa7859f441b60420b70a2e542`; its run [46030876460](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46030876460) completed successfully across all four required jobs.\n