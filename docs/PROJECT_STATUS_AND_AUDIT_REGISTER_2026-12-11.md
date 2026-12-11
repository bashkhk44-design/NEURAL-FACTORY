# NEURAL-FACTORY — Unified Project Status and Audit Register

**Snapshot date:** 2026-12-11  
**Canonical repository:** `bashkhk44-design/NEURAL-FACTORY`  
**Snapshot baseline:** `7a18a5d0b247c45a9a019c391948a00365186464`  
**Overall status:** IN PROGRESS — operational acceptance is not verified.  
**Architecture target:** one Universal Factory Orchestrator using existing reusable capabilities and shared services; no parallel set of independent factories.

> This document is the current execution/status snapshot. Older audit reports, tracker branches, and staging snapshots remain historical evidence. Where they conflict with this document, use the dated evidence and commit SHA stated here. This document does not authorize a merge, database write, provider activation, deployment, or production dispatch.

## 1. Executive status

The latest merged work has improved migration safety, customer estimates, and one narrow capability-dispatch path. The repository is **not yet a proven end-to-end customer factory**.

Verified:
- PRs #146, #149, #157, #158, #159, and #156 are merged into `main`.
- The post-merge CI run for the current baseline, run ID `48849547650`, completed all four required jobs successfully. The database-migration job completed 65/65 steps.
- The migration preflight command is explicitly read-only and is tested on disposable PostgreSQL.
- One capability, `product.store.browse_products`, has a separately gated path through the existing Store service.

Not established:
- Full customer journey from intake through estimate, explicit approval, build/test/fix, release, and delivery.
- General orchestrator dispatch for arbitrary capabilities.
- Production or shared-Neon migration readiness.
- Current hosted worker/queue health, real provider connectivity, or production deployment readiness.

## 2. Current main and verified merged work

Current `main` at this snapshot is `7a18a5d0b247c45a9a019c391948a00365186464`.

| PR | Merge commit | Verified scope |
|---:|---|---|
| #146 | `a8e111ca76b5b7332bef12bed47194a6985accb2` | Fail-closed guard when an existing schema has no migration ledger. |
| #149 | `2af7974a3a941b9e3eda669fcf8aeaa3cc03aea7` | Auditable customer project estimate contract; includes cost items, work plan, labor, AI usage, infrastructure, contingency, risks, assumptions, missing requirements, and cost ownership. AI provider costs are factory-paid. |
| #157 | `bfb3f4813cf171b2317ae73f27cc504dead08fd0` | Independent fail-closed readiness assessment for Store `browse_products`; requires the declared customer action, ready state, no missing requirements, and acceptance evidence. |
| #158 | `d2f652533419c1dc006961335ac93a7f5c05c7d7` | Narrow approved Store browse dispatch through the existing project pipeline and Store PostgreSQL service, with tenant/project and immutable capability-profile checks. |
| #159 | `48fab9f41715b8f7c352629b679c661871657abd` | Clarifies that the reconciliation planner is read-only and separate from the runner's six historical schema verifiers. |
| #156 | `7a18a5d0b247c45a9a019c391948a00365186464` | Adds `npm run db:migrate:preflight`; the preflight enforces a read-only transaction and rollback and does not execute migrations or write the ledger. |

### CI evidence

| Run | Scope | Result |
|---|---|---|
| `48774728466` | PR #157 | Four required checks passed. |
| `48802839765` | PR #158 | Four required checks passed. |
| `48805487598` | Post-merge PR #158 | Four required checks passed; database-migration 63/63, Node 22 and 24 AI quality 12/12 each, sandbox 10/10. |
| `48818173287` | PR #159 | Four required checks passed before merge. |
| `48844358909` | PR #156 | Four required checks passed before merge; database-migration 65/65. |
| `48849547650` | Post-merge current `main` after PR #156 | **Four of four checks passed**; database-migration 65/65. |

The post-merge run is available at: https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/48849547650

CI database tests use disposable PostgreSQL. They do not prove that Neon staging or production is migrated or ready.

## 3. Universal Factory and capability execution

The target remains one central orchestrator that:
1. Understands the customer's idea and asks for missing requirements one question at a time.
2. Produces a customer-readable specification, implementation plan, estimate, assumptions, risks, and dependencies.
3. Waits for explicit customer approval of the exact plan and estimate.
4. Reuses existing approved capabilities where they are ready.
5. Routes uncovered requirements through the existing custom requirements and AI build pipeline.
6. Tests the result and prepares an auditable delivery/release handoff.

### Verified narrow execution slice

The only newly verified orchestrator-related capability dispatch in this snapshot is `product.store.browse_products`.

Its route is deliberately narrow:
- Requires approved specification, approved capability profile, approved construction/design points, customer-approved estimate, and separate execution authorization.
- Re-checks tenant/project ownership, spec version, product version, selected capability, profile digest, and optional bot binding at runtime.
- Uses the existing Store catalog and PostgreSQL service.
- Does not promote the Store engine as a whole to ready.
- Does not enable unrelated Store actions, AI BUILDER, release creation, or deployment.

The general orchestrator plan remains dry-run (`dispatchAllowed=false`). The Store browse route is a separately gated pipeline/service path; it must not be described as general orchestrator dispatch.

### Readiness boundary

The nine retained domains are reusable capability packages, not nine independently complete products. Registry presence or contract tests do not establish runtime readiness. Each capability still needs its own implementation, acceptance evidence, adapter readiness, authorization tests, idempotency/recovery coverage, and customer journey acceptance.

Do not promote all of Store or any other engine based on the browse-products slice.

## 4. Migration and database safety

### Controls now in main

- PR #146 blocks migration execution when an existing application schema has no migration ledger.
- PR #159 keeps the reconciliation planner read-only and distinct from the runner's historical schema verification.
- PR #156 adds a read-only preflight command. The function itself begins `BEGIN READ ONLY`, rolls back in its cleanup path, and releases the connection. It reports readiness; it does not authorize or run migrations.
- The six known historical ledger versions remain handled by fixed, read-only schema verifiers. They are not replayed, assigned invented checksums, or silently rewritten.

### Shared Neon remains blocked

The last detailed staging evidence in `docs/STAGING_MIGRATION_RECONCILIATION_AUDIT_2026-11-27.md` is a **historical read-only snapshot**, not a current live verification. It recorded 16 ledger rows, including six historical NULL-checksum entries, plus missing and partially present schema objects. Later repository changes and disposable CI runs do not update that Neon branch.

Required before any shared staging write:
1. Obtain a fresh read-only snapshot of the exact branch, database, roles, ledger, schema objects, constraints, indexes, grants, and data invariants.
2. Reconcile every migration's complete effects, including partially applied migrations.
3. Preserve all six historical rows; do not replay or manufacture checksums.
4. Run the reviewed ordered plan on a disposable child branch and compare before/after schema and data invariants.
5. Produce a separate reviewed execution plan and obtain separate explicit approval for any shared staging write.

**No Neon DDL, DML, GRANT, migration, or data cleanup is authorized by this document.** The CI PostgreSQL result is not Neon acceptance.

## 5. Remaining audit and operational work

These are open acceptance areas, not claims that a new defect was independently reproduced on this snapshot.

| Area | Current disposition | Evidence required to close |
|---|---|---|
| Full customer journey | OPEN | Isolated Telegram/customer journey from intake through approved plan, estimate, capability/custom build, tests, release approval, and delivery. |
| General capability dispatch | OPEN | Plan/version-bound dispatch for additional capabilities, each behind independent readiness and customer/manager approval. |
| Nine-domain readiness | OPEN | Per-capability implementation, acceptance evidence, ready adapters, tenant isolation, idempotency, retries, and operational runbook. |
| Persistent workers and queues | NEEDS FRESH VERIFICATION | Current hosted service configuration, producer/consumer wiring, health, lease ownership, restart/recovery, and delivery evidence. Old Render/Cloudflare observations are historical snapshots only. |
| Neon migration reconciliation | BLOCKED | Fresh read-only audit, complete migration-effects reconciliation, disposable child-branch rehearsal, then separate authorization. |
| Provider management | OPEN | Owner-authorized provider registry, tenant-scoped encrypted credentials, capability declarations, opt-in binding, cost/consent flow, and isolated tests. No provider is enabled by this report. |
| End-to-end tracing and metrics | NEEDS REVALIDATION | Shared correlation ID propagation, durable audit events, retry/lease metrics, and tests across Telegram → session → outbox → worker → notification. |
| Error and secret handling | NEEDS REVALIDATION | Verify all logs, durable error fields, provider request/response paths, and retries use safe redaction without losing retry semantics. |
| Security scanning | NEEDS VERIFICATION | Confirm repository-level dependency, secret, and code scanning coverage and a documented triage policy. |
| Hosting/release operations | OPEN | Current hosting ownership, worker placement, monitoring, backup, rollback, release artifact integrity, and explicit deployment authorization. |

### Previously recorded audit findings

The 2026-11-30 audit register identified risks around central-plan enforcement, binding customer approval to the exact plan, deterministic secret redaction, migration/bootstrap safety, staging schema drift, capability readiness, AI spend governance, authorization at service boundaries, audit/usage write paths, CI security scanning, and stale operational evidence.

Some of those areas have since received merged remediation (including secret-handling, approval/worker, usage-budget, migration-ledger, estimate, and capability-dispatch work). Do not carry the old finding status forward unchanged. Revalidate each finding against current `main` before closing it; preserve the original audit document as historical evidence.

## 6. Open pull-request inventory and disposition

The following PRs were open when checked for this snapshot. Compare counts below are against current `main` SHA `7a18a5d0b247c45a9a019c391948a00365186464`; they explain why these old heads are not merge-ready.

| PR | Branch purpose | Ahead / behind current main | Disposition |
|---:|---|---:|---|
| #147 | Earlier full audit-register refresh | 3 / 102 | Superseded by this consolidated status; preserve branch/history, do not merge stale head. |
| #148 | Earlier master tracker refresh | 3 / 102 | Superseded by this consolidated status; preserve branch/history, do not merge stale head. |
| #136 | Earlier audit-register refresh | 13 / 202 | Duplicate audit path; preserve unique historical evidence only. |
| #125 | Earlier shorter audit register | 1 / 206 | Duplicate audit path; preserve unique historical evidence only. |
| #46 | Historical unification tracker and inventory | 89 / 371 | Historical snapshot only; do not use as current execution ledger. |
| #45 | Historical read-only preflight proposal stacked on #44 | 80 / 373 | Do not merge wholesale; the read-only preflight work has since been implemented and merged through PR #156. |
| #44 | Historical migration/bootstrap/reconciliation stack | 50 / 373 | HOLD. Do not run its write path or merge wholesale; review only individually justified deltas after fresh migration safety analysis. |

No PR in this inventory was closed or deleted as part of this update. No branch history was rewritten. The new document is intended to provide one current status record without merging duplicated or stale branches.

## 7. Execution sequence from this snapshot

1. Review and merge this documentation PR only after its content and CI are checked.
2. Revalidate the remaining audit findings against current `main`; update statuses only with source/test evidence.
3. Complete the next single capability vertical slice, preserving the existing shared service and approval boundaries.
4. Verify persistent worker/outbox operation and recovery in an isolated environment.
5. Complete an end-to-end customer journey through build, test, release preparation, and delivery.
6. Separately plan any Neon staging reconciliation; do not combine it with application work or infer authorization from CI.

Do not start a later phase while the current acceptance gate is still open.

## 8. Change and authorization record

This PR adds documentation only. It does not change application code, tests, migrations, SQL, database state, Cloudflare, Render, secrets, provider bindings, Telegram webhooks, or deployment configuration. It does not merge or close any other PR.

Any shared database mutation, provider activation, live customer dispatch, webhook change, or deployment requires its own explicit approval.
