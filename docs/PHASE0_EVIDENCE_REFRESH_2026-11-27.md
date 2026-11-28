# Phase 0 evidence refresh and formal closure — 2026-11-28

## Scope and baseline

This evidence refresh is based on the canonical repository `bashkhk44-design/NEURAL-FACTORY`,
with `main` at `4488bc106103186efce04458884ee3f3cf32a885` (PR #84 squash merge).

It records checked-in implementation and CI evidence only. It does not claim production
readiness, live-provider acceptance, staging readiness, or permission to run migrations
against a shared Neon environment. No production database, external provider, Telegram
bot, deployment, or secret was touched for the work recorded here.

## Phase 0 requirements and evidence

| Requirement | Current evidence | Result and boundary |
|---|---|---|
| Correlation ID end-to-end | Telegram ingress, conversation/outbox/worker/result-notification paths and associated tests on `main` | Correlation ID is derived at ingress and propagated through the asynchronous path. This is code/test evidence, not proof of tracing in a deployed environment. |
| Injectable unified metrics | PR #82, merge commit `656fc6562d96635a8f2c02ee8d655f984c50661b`; CI run [46090967989](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46090967989) | Injectable metrics interface and deterministic assertions cover success/failure/retry/lease-loss and outbox/result-notification measurements. All four required CI checks passed on PR head `b0d681d0d18896ac09d37fb530084fe9925939c4`. |
| Safe error logging/redaction | PR #83, merge commit `77f37d1dc8352be94ce259f5fcd2324678e7ed2b`; CI run [46091061273](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46091061273) | Error summaries use fixed safe fallbacks rather than persisting raw `error.message`; tests check representative error sinks and secret non-disclosure. All four required CI checks passed on PR head `78f3dfd8fb46f649628a78c0f1a04dfe9974a55a`. Static scans/tests do not prove every possible future logging sink is safe; new sinks must retain this policy. |
| Provider timeout after acceptance and reconciliation | PR #84, merge commit `4488bc106103186efce04458884ee3f3cf32a885`; CI run [46094313850](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46094313850) | Disposable-PostgreSQL integration test simulates provider-side acceptance followed by a lost response, persists `reconciliation_required`, recovers through `getStatus` with the original idempotency key, verifies the audit transitions, and proves no second submit. The provider is deterministic/fake; this does not validate a real provider API or live external behavior. All four required CI checks passed on PR head `d436ff40ee3db4beeb052556eb889ccd290a6e94`. |
| Real PostgreSQL integration in isolated CI | CI runs above, especially `database-migration` in run 46094313850 | PostgreSQL integration suite ran in CI's disposable isolated database. The final job completed successfully (58/58 steps). This is not evidence of staging/production database readiness and authorizes no shared-database migration. |
| Nine-engine fail-closed gate | `test/product-engine-nine-engine-acceptance-parity.test.js` and `product-engine-registry.js` on current `main` | Registry parity is tested; all nine engines remain `contract_only`, `ready=false`, and without acceptance evidence. Customer dispatch remains blocked until each engine independently meets its acceptance gate. |

## CI evidence summary

The four required checks for each cited PR were `ai-quality (22)`,
`ai-quality (24)`, `sandbox-integration`, and `database-migration`.

- PR #82: run [46090967989](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46090967989), all four checks successful on the exact PR head.
- PR #83: run [46091061273](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46091061273), all four checks successful on the exact PR head.
- PR #84: run [46094313850](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46094313850), all four checks successful on the exact PR head; PostgreSQL job completed 58/58 steps.

These are CI results for the listed PR heads, not a new CI run on this documentation-only change.

## Phase 0 disposition

**Phase 0 is formally closed as of the successful review and merge of PR #85** (`5521efd7c7fea91f1929d92f56588e8103a235de`). The evidence refresh is on the canonical `main` branch. The closure review confirmed:
1. The evidence matches the checked-in source and the exact historical CI heads listed above.
2. All nine engines remain fail-closed; none was promoted during Phase 0.
3. Fake-provider and disposable-PostgreSQL tests are not treated as live-provider, shared Neon, staging, or production readiness.
4. The next product-engine scope is Media, subject to the separate shared engine-readiness foundation gate in `docs/NINE_ENGINE_PRODUCTION_READINESS_PLAN.md`.

## Explicit non-claims

- No live external provider has been connected or accepted.
- No production/staging deployment or database migration was performed.
- No engine is ready for customer use; all nine remain `contract_only`.
- CI success does not replace per-engine Telegram journey, sandbox/provider, operational, security, and acceptance evidence.

