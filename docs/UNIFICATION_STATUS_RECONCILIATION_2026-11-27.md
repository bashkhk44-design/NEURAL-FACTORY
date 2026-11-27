# NEURAL-FACTORY — current repository reconciliation

Updated: 2026-11-28  
Repository: `bashkhk44-design/NEURAL-FACTORY`  
Authoritative integration branch: `main`

## Verified repository state

- Current `main` SHA at this review: `783157a7970065f0416283b3850a13347628d334`.
- This is the only approved repository for new work. `BOSS-WHATSAPP-BOT` is historical reference only.
- PR #25 is **closed, not merged**; it is a 239-commit stacked branch based on an old PR #24 head and is not part of current main.
- Open PR inventory at this review: **#44, #45, #46, #74**.
  - #44 and #45: historical migration branches; read-only hold. Do not run apply paths.
  - #46: stale tracker; do not merge as-is.
  - #74: this documentation reconciliation; corrected head `d3b2a685d3b8e22e277ec477fc962edcaa0329a5` passed all four required CI jobs in run [46078629483](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46078629483).
- Recently merged PRs:
  - #75 — safe error summaries in customer-bot/project-AI/queue worker paths; merge commit `3525e437adf2312eeb0ec739f68c96a0a1d29cfe`. Its four required CI jobs passed on head `576385f126a34a2fb09dda5f030983ed5edb9282`, run [46029984951](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46029984951).
  - #76 — runtime-monitor and result-notification lease-renewal redaction; merge commit `6ac94e6af4fc463fa7859f441b60420b70a2e542`. Its four required CI jobs passed on head `038c9f316836c5f8a75ef6a3aee3fcf554c32ebb`, run [46030876460](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46030876460).
  - #77 — webhook ingress and worker startup/shutdown error redaction; merge commit `ddba5d32799dd0b0aeafac9bf421db329eed0c5c`. Its four required CI jobs passed on head `1ad25aa87d5d76b236cd34298a41de75b55a4fab`, run [46037813765](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46037813765).
- PR #78 — redaction in product-engine worker supervisor, health server, platform Telegram inbox failure persistence, custom approval, and manual operation logs; merge commit `783157a7970065f0416283b3850a13347628d334`. Its four required CI jobs passed on head `485e55a2e6863dbfc682cd7cf037445bfbcc98cf`, run [46075044580](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46075044580).
- PR #74's corrected document head passed all four required CI jobs (run [46078629483](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46078629483)); the diff was reviewed as documentation-only before merge.

## Phase status

| Phase | Verified status |
|---|---|
| Phase 0 — shared foundation | **NOT FORMALLY CLOSED**. Shared queue/outbox, leases/retries, tenant authorization, AES-GCM handling, and disposable-PostgreSQL integration coverage exist. Correlation IDs, metrics, complete error-sink audit, and provider-specific recovery evidence remain open. |
| Phase 1 — repository baseline | Historical tracker marked VERIFIED; this pass does not re-certify every historical gate. |
| Phase 2 — consolidation | **IN PROGRESS**. Review historical stacked PRs against current main; merge only current-main-based changes with verified missing behavior. |
| Engine implementation | Not cleared to begin until Phase 0 is formally closed. |

## Nine-engine readiness

The nine active engines remain `contract_only`, with `acceptanceEvidence=[]` and `ready=false`:

1. Media
2. Topups
3. Store
4. Restaurant
5. Booking
6. Services
7. Support
8. Payments
9. Custom

Games is retired/compatibility-only. Shared intake or contract parity tests do not establish engine acceptance. Each engine requires its own end-to-end lifecycle evidence: persistence, tenant/owner authorization, Telegram flow, idempotency, retries/recovery, and provider sandbox evidence where applicable.

## Confirmed shared integration evidence

PR #68's disposable PostgreSQL CI run [46001786808](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46001786808) completed all four jobs, including 54 numbered database integration steps covering shared Telegram intake paths, tenant authorization, owner approval callback, Store-linked atomic payment settlement, top-up records, and schema/constraint/preserved-row checks.

This proves only the exercised automated test paths. It does not establish live provider connectivity, production readiness, or acceptance of all nine engines.

PR #72 and #73 were merged after all four required CI jobs passed:
- #72: concurrent AI worker claim test and disposable-PostgreSQL-only test guard.
- #73: customer Telegram error logging and durable webhook error redaction.

## Phase 0 evidence and remaining gaps

### Existing evidence

- Engine contract/registry and fail-closed readiness: `product-engine-contract.js`, `product-engine-registry.js`, `product-engine-readiness.js`, and focused tests.
- Tenant-scoped records, originating bot binding, audit metadata, and state transitions: `product-engine-records.js` and its tests.
- Telegram update idempotency: unique bot/update identity and receipt paths in `platform-queue.js`, `telegram-update-handler.js`, and `product-engine-conversation-repository.js`.
- Queue/outbox lease, retries, fencing, and recovery: `queue-worker.js`, `platform-queue.js`, `product-engine-conversation-outbox-worker.js`, and integration tests.
- AES-256-GCM token handling and tamper rejection: customer-bot and Telegram update paths with PostgreSQL integration tests.
- Redaction work merged in #71/#73/#75/#76/#77/#78 covers shared worker/outbox, customer bot, project-AI worker, queue worker, runtime monitor, result-notification lease renewal, webhook ingest, webhook/worker startup/shutdown, product-engine supervisor, health server, platform Telegram inbox failure persistence, custom approval, and manual operation logs. A complete repository-wide audit is still required before claiming all error sinks are safe.

### Remaining acceptance gaps

1. **Correlation IDs:** no explicit end-to-end `correlationId`/`traceId` contract has been verified. Existing Telegram update, job, record, conversation, and outbox IDs are distinct identifiers. Add propagation and a test spanning inbound update → conversation/outbox → queue job → worker → result notification.
2. **Operational metrics:** runtime monitor reports health/issue counts, but no shared tested contract for success/failure/retry counters or latency/attempt metrics has been verified. Add a small metrics interface and deterministic tests.
3. **Error-sink audit:** continue the source-wide audit after #75/#76/#77/#78. The inspected `failPlatformJob` path persists fixed text `Job execution failed`, not raw `error.message`; continue checking expiry/recovery and all other logging/persistence paths.
4. **Provider recovery:** shared retries and lease fencing are covered, but timeout-after-acceptance and reconciliation remain engine/provider-specific acceptance requirements.

Phase 0 remains **NOT FORMALLY CLOSED** until correlation IDs, operational metrics, the complete error-sink audit, and provider-level recovery evidence are completed and recorded.

## PR #75 failure analysis

The earlier run [46017689035](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46017689035) failed in `database-migration` at “Exercise distributed manager bot controls.” PostgreSQL startup, migrations, and schema setup completed; four assertions still expected raw error messages. PR #75 changed those assertions to the fixed safe summary `Manager command failed`; it did not weaken migrations, database guards, lease fencing, or production configuration.

## Safety rules

- Keep #44/#45 on read-only hold. No migration apply, DDL/DML, grants, or shared/production database changes.
- Do not merge #46 or closed historical branches wholesale.
- Do not promote engine readiness based on shared tests.
- No production deployment, live Telegram action, secret rotation, or Cloudflare/Neon configuration change was performed for these PRs.
