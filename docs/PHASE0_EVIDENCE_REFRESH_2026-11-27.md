# Phase 0 evidence refresh — 2026-11-27

## Scope and baseline

This is a documentation-only evidence refresh based on `main` at commit
`cd11759d31e6ed9cc2bc157bcb66c64e1dee5c68` (PR #64 merge commit).

This document records what the checked-in tests and cited CI runs demonstrate.
It does not claim production readiness, a completed live-provider acceptance,
or permission to run migrations against a shared Neon environment.

## Verified source and test coverage

| Area | Evidence in `main` | What it establishes |
|---|---|---|
| Nine-engine inventory and fail-closed dispatch | `test/product-engine-nine-engine-acceptance-parity.test.js` | Exact nine-engine parity; engines remain `contract_only`, have no acceptance evidence, and customer dispatch rejects before database access. |
| PostgreSQL TLS policy | `test/postgres-ssl.test.js`, `test/worker-startup-validation.test.js`, `test/termux-worker-tls.test.js` | TLS certificate verification defaults to enabled; unsupported modes are rejected; disabling TLS requires explicit configuration. Termux preflight checks expected database identity. |
| Migration integrity and legacy reconciliation | `test/migration-runner.test.js` | Approved checksums and inventory are enforced; unknown or mismatched ledger entries block; legacy schema checks are read-only and known NULL-checksum rows are skipped without checksum adoption or SQL replay. |
| Telegram webhook authorization and encrypted token material | `test/telegram-update-handler.test.js`, `test/telegram-update-handler.postgres.integration.test.js` | Authorization predicates, complete AES-GCM material, lease ownership, failure retryability, and concurrent bot initialization are covered by unit/integration tests. |
| Engine customer journeys and shared workflows | CI run below | The recorded run reports the database migration, sandbox integration, and AI quality jobs successful, including the listed engine-intake and payment/authorization paths. |

## CI evidence

- PR #64 workflow run: https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/45958952961
  - Checked PR head: `5a87d9202f5a46532fc12aa2614275e63af13653`
  - Recorded result: `database-migration`, `ai-quality (22)`, `ai-quality (24)`, and `sandbox-integration` succeeded.
  - PR #64 was subsequently merged as `cd11759d31e6ed9cc2bc157bcb66c64e1dee5c68`.
- PR #65 reconciliation-evidence workflow run: https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/45956615684
  - Recorded result: success for the run associated with merge commit `26d3f6b6e71edb9695cf80d7a91599fc5d5dc232`.

These are historical CI results, not a claim that a new workflow ran on this documentation branch.

## Phase 0 disposition

**Evidence-backed status: substantially covered by existing automated tests; formal closure is not asserted here.**

Remaining closure work is documentary/review work:
1. Reconcile the master tracker against current `main` and replace stale branch/SHA conclusions with current evidence.
2. Have the refreshed evidence reviewed; preserve the rule that no engine is promoted from `contract_only` during Phase 0.
3. Start Media only after the Phase 0 closure decision is recorded.

No database changes, migrations, grants, deployments, or engine implementation changes are part of this evidence refresh.
