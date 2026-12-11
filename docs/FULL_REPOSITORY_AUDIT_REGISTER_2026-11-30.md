# NEURAL-FACTORY — Full Repository Audit Register

**Audit date:** 2026-11-30  
**Repository:** `bashkhk44-design/NEURAL-FACTORY`  
**Initial audit baseline:** `main` at `14d7fe71f801c14c836ff06fcaafb83a2c5c98a3`  
**Follow-up baseline:** `main` at `73d5720dc2833c6116019161c921127f8950e206`  
**Architecture target:** one Universal Factory Orchestrator; reusable capabilities behind a shared service; no independent nine-engine product architecture.  
**Report status:** initial consolidated register with a current-main follow-up; several findings remain open and require independent verification.

## 1. Executive summary

The repository contains substantial safety controls: customer/project ownership checks in many data-access paths, encrypted project-secret storage, version-bound AI jobs, attempt/lease fencing, immutable release artifacts, and explicit customer/manager release approvals. The current orchestrator is deliberately planning-only: it accepts dry-run planning, always returns `dispatchAllowed: false`, and emits no side effects.

Those controls do not yet add up to an operational factory. The initial audit found an intake fallback and missing worker route guard; current-main follow-up has since added an unconditional AI DESIGNER plan/fingerprint guard and rejects invalid approval plans. PR #137 now covers the Telegram fallback-to-customer-approval webhook boundary, and PR #138 separately proves that the real approval repository persists the customer-approved plan and the durable ANALYST/DESIGNER workers consume that same plan on isolated PostgreSQL. These complementary regressions pass CI, but they are not one single callback-to-worker test, do not authorize dispatch, and do not establish production readiness. Capability domains remain `contract_only`, and the shared product-engine service is not yet connected to the central plan as an approved execution path.

The initial audit identified the Neon staging bootstrap workflow as the highest-risk operational finding. Current-main follow-up: PR #134 disabled that workflow fail-closed. Historical least-privilege and staging-schema findings remain open and are not cleared by disabling the workflow.

A read-only inspection of the connected Neon staging branch found migration/schema drift. No database mutation was performed.

## 1A. Current-main follow-up (2026-12-10)

This addendum refreshes the repository and PR status against the live `main` baseline observed on 2026-12-10. It is a targeted follow-up, not a complete re-audit of every tracked file or a live production acceptance test.

- **Current `main`:** `ec36fc548c085b364309a8352e487a6fda654a61` (PR #145). The audit findings below must be read against this baseline, not the historical snapshots in Sections 3–7.
- **Migration-ledger P0:** current `main` has not yet received the fail-closed missing-ledger guard. PR #146 proposes that guard on head `5fbef980ea065f8307a4fe1a8bea5de939763eda`. Both latest Actions runs on that SHA passed all four required jobs: AI Suite Quality (Node 22 and Node 24), sandbox-integration, and database-migration. The PostgreSQL job exercised both a pre-existing application schema and a clean database; the unit regression asserts that the blocked case performs no CREATE/ALTER, BEGIN, or ledger INSERT. PR #146 remains open and unmerged; the fix is therefore **validated on its PR branch but not yet present in main**. Do not treat the P0 as closed on main until the PR is independently reviewed and merged.
- **Merged remediation since the older audit addendum:** PR #137 and PRs #140–#145 are merged. Their delivered scope includes the Telegram approval/worker boundary, secret-redaction hardening at several boundaries, atomic ANALYST enqueue with customer approval, and project-scoped AI usage accounting/budget guards. PRs #138 and #139 are closed unmerged; their relevant approval-to-worker coverage was subsequently incorporated into later work. This status supersedes older text that describes #138/#139 as open.
- **Initial open-PR inventory:** before the two documentation refresh PRs from this review were created, the repository-wide search returned #146, #136, #125, #46, #45, and #44. The audit-register refresh is proposed in this PR (#147); the tracker refresh is proposed separately in PR #148. Both remain open and unmerged.
- **Audit-register duplication:** #125 and #136 both add `docs/FULL_REPOSITORY_AUDIT_REGISTER_2026-11-30.md`. #136 is the more developed version and preserves the original audit plus a follow-up, while #125 is an earlier shorter duplicate. Neither is merged. Keep one canonical audit-register document; do not merge both copies.
- **Migration hardening stack:** #44 is 50 commits ahead and 271 behind current main and changes core migration, database initialization, approval, and release code. #45 is stacked on #44, 80 commits ahead and 271 behind current main, and also changes the migration runner and tests. Both are divergent historical proposals, not safe direct merge units. Preserve their branches and history; reconcile only individually proven deltas if a current requirement remains unmet. Their old CI results do not validate their current heads against today's main.
- **Unification tracker:** #46 is documentation-only, but its base is 269 commits behind current main. Its tracker and repository inventory still describe the 2026-11-26 baseline and contain historical PR/branch counts. Preserve it as historical project tracking evidence; do not treat it as the current execution ledger until refreshed.
- **Operational readiness:** the central orchestrator is still a planning/approval foundation rather than a proven end-to-end autonomous factory. The customer plan does not yet provide a complete structured estimate of provider usage, infrastructure cost, resources, contingency, and duration. Capability selection is not yet proven to dispatch through a real capability executor. The full customer journey test stops at dry-run approval and does not prove BUILDER through delivery.
- **Hosting evidence:** the previously inspected Render staging service was attached to the legacy repository and no dedicated background worker was identified; the Cloudflare queues had no registered producers/consumers in that inspection. These are configuration snapshots requiring a fresh read-only verification before any staging runtime claim. No hosting change is authorized by this report.
- **Neon/Staging:** this addendum does not claim a fresh live Neon schema, role, branch-isolation, or connection audit. No DDL, DML, GRANT, migration, deployment, secret change, provider activation, or production dispatch was performed.

The factory must not be declared launch-ready until a real isolated end-to-end run proves customer intake, plan and estimate, explicit approval, capability dispatch, persistent worker/outbox processing, recovery, product testing, and delivery.
## 2. Scope and evidence standard

Reviewed the current `main` tree, core intake/approval/AI-worker/orchestrator paths, product-engine registry/service/readiness contracts, migration runner, staging bootstrap workflow, CI workflow, and the existing staging/runtime audit documents. The tree contained 425 entries at the audited baseline. This is a cross-component source audit, not a line-by-line audit of every tracked file.

Evidence labels:
- **Confirmed:** directly visible in current source or directly observed in a read-only database query.
- **Strong indication:** the reviewed call path demonstrates the gap, but a wider call-site/runtime check is still required.
- **Needs verification:** absence was not proven conclusively; retain as a verification task, not a confirmed vulnerability.

Severity:
- **P0 — Stop:** do not run the affected operation until corrected.
- **P1 — High:** must be resolved before factory execution or customer production.
- **P2 — Medium:** required for safe operational readiness.
- **P3 — Low:** hygiene or maintainability.

No source code, branch protection, secrets, Cloudflare configuration, deployment, or Neon data/schema was changed during this audit. All Neon queries were read-only.

## 3. Initial audit findings (historical baseline)

The findings in Sections 3–7 below preserve the original audit snapshot at `14d7fe71f801c14c836ff06fcaafb83a2c5c98a3`. They are not a statement of current PR state. Use Section 1A for verified follow-up dispositions against current `main` (`73d5720dc2833c6116019161c921127f8950e206`).

### NF-AUD-001 — Intake fallback can bypass the central orchestrator

**Severity:** P1 — High  
**Confidence:** Confirmed  
**Area:** Customer intake / orchestration / AI worker  
**Evidence:**
- `intake-bot.js:269-343`: the AI intake error path switches to `aiFallback`, deletes `orchestrationAnalysis`, and continues with the fallback question flow.
- `intake-bot.js:610-650` (review approval callback): orchestration planning is created only when `approvedSpec.orchestrationAnalysis` exists.
- `project-ai-worker.js:380-435` on current `main`: the design job calls `design()` after loading the approved project; current `main` has no central-route gate at this point.
- Open PR #124 proposes a design gate, but its patch runs only when the spec has its own `orchestrationAnalysis` property. The fallback deliberately deletes that property, so this condition does not close the fallback path.
**Impact:** A new customer project can reach review/approval and subsequent AI design without a central orchestration analysis/plan. This violates the agreed invariant that every new project passes through the central brain.
**Required remediation:** Make a valid, persisted central analysis and plan mandatory for every new project before review approval and before any AI DESIGNER/BUILDER job. If AI is unavailable, fallback may continue collecting requirements, but it must remain in a non-approvable state until the central analysis succeeds. Preserve an explicit, separately tested compatibility path for genuinely pre-orchestrator legacy projects only.
**Regression tests:** AI failure → fallback → review → approval must be rejected; missing analysis/plan must block design; invalid route must block design; legacy project compatibility must be explicitly identified and tested.

### NF-AUD-002 — Customer approval is not bound to the exact central plan

**Severity:** P1 — High  
**Confidence:** Confirmed  
**Area:** Customer consent / specification integrity  
**Evidence:**
- `intake-bot.js` review-summary path calls `renderOrchestrationDryRunReport`, so the customer review already includes the central dry-run route and capability disposition; it is inaccurate to characterize the review screen as omitting the plan entirely.
- Before PR #139, `project-db.js:610-660` checked project ownership and wrote an approved spec, but did not itself require the project to remain in `collecting_requirements`, require a matching review-stage intake session, or bind the submitted spec to the exact reviewed session data and central-plan fingerprint.
- PR #139 proposes that transaction-level binding and isolated-PostgreSQL regression coverage; it remains unmerged and its corrected CI is pending.
**Impact:** `customer_approved` can mean approval of the displayed feature summary rather than informed approval of the actual central routing plan. The database API also relies on caller-side workflow checks for the review-state boundary.
**Required remediation:** Render a customer-readable summary of intended behavior, material integrations/provider dependencies, data use, and material cost-bearing choices. Bind the approval record to the exact immutable spec version and orchestration-plan digest. Enforce state transition and session ownership inside the approval transaction; reject missing/invalid central plans for new projects.
**Regression tests:** Approval with no review session, wrong project owner, stale spec version, missing plan, changed plan digest, and concurrent approval must fail atomically. Confirmed approval must reference one exact spec version and plan digest.

### NF-AUD-003 — Secrets can enter persisted conversation/spec data and AI prompts without deterministic redaction

**Severity:** P1 — High  
**Confidence:** Confirmed for raw data flow; exposure depends on what customers submit  
**Area:** Privacy / credential handling  
**Evidence:**
- `ai-intake.js:105-185`: conversation history and known intake fields are copied into the model request; secret handling is expressed as prompt instructions, not a deterministic pre-send redaction boundary.
- `project-db.js:285-330`: `addConversationMessage` stores supplied message content and metadata as received.
- `intake-bot.js:269-343`: intake data and conversation history are passed into the AI intake flow and fallback content is persisted.
- The separate `project_secrets` store encrypts designated secret values, but does not automatically protect ordinary conversation messages/specification JSON.
**Impact:** A customer who pastes an API key, password, token, or payment credential into a normal message may cause it to be stored in conversation/spec data and forwarded to an AI provider. Prompt instructions alone cannot prevent this.
**Required remediation:** Add deterministic secret detection/redaction before database persistence and before every provider request. Store only redacted text in conversation/spec records. If secret-like content is detected, do not forward it; notify the customer and direct them to a dedicated encrypted secret-entry flow. Define retention/deletion rules for existing sensitive conversation data.
**Regression tests:** API keys, bearer tokens, passwords, private keys, and card-like values must be redacted before persistence and provider invocation; ordinary text must remain usable; redaction must apply to history, current message, known fields, clarification answers, and retries.

### NF-AUD-004 — Staging bootstrap is not aligned with the migration runner's target contract

**Severity:** P0 — Stop  
**Confidence:** Confirmed  
**Area:** Neon migration safety / CI operations  
**Evidence:**
- `.github/workflows/neon-staging-bootstrap.yml:1-40`: workflow dispatch confirmation names `BOSS-BOT-STAGING/production/neondb`; the job sets `DATABASE_URL` and `APP_DATABASE_URL`, but does not set `STAGING_DATABASE_URL` or `STAGING_OWNER_DATABASE_URL`.
- `.github/workflows/neon-staging-bootstrap.yml:70-100`: it runs `initDatabase()` before `npm run db:migrate`.
- `migrations/runner.js:290-345`: migration runner requires `STAGING_DATABASE_URL`, `STAGING_OWNER_DATABASE_URL`, and `DATABASE_URL`; it checks staging app/owner target equality, owner role, and that staging differs from `DATABASE_URL`.
- The workflow preflight checks database name and role but does not pin/verify the exact Neon host or branch identity; workflow_dispatch checks out the selected ref.
**Impact:** On the reviewed workflow definition, base schema DDL can run before the migration command fails because its required staging variables are absent. The workflow can therefore leave partial schema state. Its target guard is weaker than the migration runner's intended exact-target guard.
**Required remediation:** Disable this workflow until fixed. Require a protected GitHub Environment, pin the intended branch, pass all runner variables explicitly, compare exact approved Neon hostname/database/branch identity before any DDL, and make the entire operation fail before the first write if any guard is missing. Prefer a separate read-only preflight and disposable-branch rehearsal before a write workflow is enabled.
**Regression tests:** Workflow contract test must prove missing/mismatched host, branch, database, app role, or owner role fails before `initDatabase`; prove migration runner receives all required variables; prove no DDL occurs on preflight failure.

### NF-AUD-005 — Staging bootstrap grants application CRUD over every public table

**Severity:** P1 — High  
**Confidence:** Confirmed  
**Area:** Database least privilege  
**Evidence:**
- `.github/workflows/neon-staging-bootstrap.yml:95-145`: the grant step applies `SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public` and corresponding broad default privileges to `boss_staging_app`.
**Impact:** The application role receives access to every current and future public table, including tables that may contain administrative, audit, secret-adjacent, billing, or internal workflow data. This undermines table-level least privilege and increases the impact of an application compromise.
**Required remediation:** Replace blanket grants with an explicit role/table/operation matrix. Separate customer runtime, platform ingress, worker, migration owner, and admin roles. Grant only the minimum operations required by each service; avoid broad default privileges.
**Regression tests:** Catalog-based privilege tests must assert allowed and denied table/column/sequence access for each role, including newly created tables.

### NF-AUD-006 — Connected staging database is behind the current migration manifest

**Severity:** P1 — High  
**Confidence:** Confirmed by read-only snapshot  
**Area:** Staging schema / migration reconciliation  
**Evidence:**
- Read-only Neon inspection of project `BOSS-BOT-PLATFORM-STAGING`, branch `staging` (`br-royal-credit-be4ws4za`), database `neondb`: 16 ledger rows; 10 non-NULL checksums exactly match current manifest entries; six historical NULL-checksum rows passed their version-specific read-only schema checks.
- Current `main` `migrations/runner.js` manifest contains 36 approved migration files. 26 manifest versions are absent from the staging ledger.
- The same read-only catalog inspection found only 25 public base tables and found key product-engine/capability relations absent, including `product_engine_records`, `product_engine_conversation_sessions`, `product_engine_conversation_outbox`, `product_engine_result_notifications`, and `project_capability_profiles`.
- The runtime role `boss_cf_queue_staging` was found to lack the expected column-level SELECT/INSERT/UPDATE privileges and sequence USAGE on `platform_bot_inbound_updates` in that inspected branch.
**Impact:** Current code paths that depend on the absent product-engine schema and ingress privileges cannot be considered ready on this staging branch. A normal migration-runner invocation is also blocked by historical ledger entries unless all historical rows satisfy their exact schema checks and the full migration effects are reconciled.
**Required remediation:** Do not run the migration sequence directly on staging. Reconcile all six historical rows individually; inspect all 26 unrecorded migrations against live columns, constraints, indexes, triggers, functions, grants, and data invariants; rehearse the exact ordered plan on a disposable child branch; compare pre/post snapshots and run integration tests; request separate explicit authorization before any staging write.
**Regression tests:** Automated preflight must detect partial objects, missing grants, unknown ledger rows, checksum mismatch, and incomplete schema effects; rehearsal must prove idempotency and preserve all historical ledger evidence.

### NF-AUD-007 — Product-engine domains are contracts, not accepted runtime capabilities

**Severity:** P1 — High  
**Confidence:** Confirmed  
**Area:** Universal factory / capability execution  
**Evidence:**
- `product-engines/store.js`, `product-engines/restaurant.js`, and `product-engines/media.js` declare `implementationStatus: 'contract_only'`; the same status is present in the other registered product domains.
- `product-engine-readiness.js:8-30` requires `implementationStatus === 'implemented'`, acceptance evidence, and all adapters ready before a domain is runtime-ready.
- `universal-factory-orchestrator.js:20-90` only produces a dry-run plan and always returns `dispatchAllowed: false`.
- `product-engine-service.js` exposes a shared dispatch service and computes readiness, but there is no approved central-plan-to-service execution path in the current orchestrator.
**Impact:** The existence of nine domain definitions, catalogs, or handlers must not be represented as nine working products or as a ready factory. The central brain cannot yet dispatch a customer's selected ready capability.
**Required remediation:** Keep one central orchestrator. Treat domain modules as reusable capability packages, not independent product engines. Define a capability acceptance contract and prove one end-to-end vertical slice through plan → approval → capability readiness → shared service dispatch → result notification, while keeping provider integrations opt-in and execution disabled until separately approved.
**Regression tests:** A route marked ready must fail closed unless the selected capability has acceptance evidence and a ready adapter; the orchestrator must dispatch only the exact customer-approved plan/version.

### NF-AUD-008 — AI spend limits and per-customer quotas are not demonstrated

**Severity:** P1 — High  
**Confidence:** Needs verification  
**Area:** AI cost governance  
**Evidence:**
- `intake-bot.js:297-305` increments `aiIntakeTurns`, but the reviewed path does not enforce a per-user/per-project quota or monetary budget.
- `ai-intake.js` sends bounded history and fields, but prompt-size limits are not a substitute for request-count or spend controls.
- The repository defines an `ai_usage` table, but the reviewed searches did not establish a complete provider-cost recording and budget-enforcement path.
**Impact:** Repeated customer messages or retries may create unbounded provider usage relative to the factory's budget. The factory is expected to pay AI costs.
**Required remediation:** Trace every provider call and retry; record provider/model, input/output tokens, estimated cost, project/customer, request ID, and outcome. Enforce atomic per-turn, per-day, per-project, and global limits before provider invocation; add admin alerts and a hard stop. Keep a free/low-cost provider policy explicit rather than inferred from model names.
**Regression tests:** Concurrent requests cannot overspend a budget; retries count toward limits; provider failures are accounted for; limits stop new calls without corrupting intake state.

### NF-AUD-009 — Clarification service trusts a supplied admin identifier

**Severity:** P2 — Medium  
**Confidence:** Confirmed boundary weakness; exploitability depends on all call sites  
**Area:** Authorization / service boundary  
**Evidence:**
- `project-spec-clarifications.js:5-25` validates that `adminTelegramId` is present but does not independently resolve or authorize it.
- `saveProjectClarification` and `createClientClarificationRequest` accept that identifier as input. The Telegram route performs an admin check before calling these functions, but the service layer itself trusts its caller.
**Impact:** Any future caller or test harness that invokes these functions without the Telegram authorization guard could write an admin clarification while merely supplying an identifier string.
**Required remediation:** Pass an authenticated authorization context or an injected `assertAuthorizedManager` capability into the service and enforce it at the service boundary. Do not treat a caller-provided ID as proof of authorization.
**Regression tests:** Direct service invocation by an unauthorized actor must fail; authorized manager context succeeds; actor identity is persisted from the verified context only.

### NF-AUD-010 — General audit and AI usage ledgers lack a proven write path

**Severity:** P2 — Medium  
**Confidence:** Needs verification  
**Area:** Observability / accountability  
**Evidence:**
- The foundation migration defines `ai_usage` and `platform_audit_logs`.
- Repository searches during this audit did not identify a complete centralized write path covering AI provider usage/cost and privileged platform actions.
- Project-specific events exist, but they are not equivalent to a global security/audit trail or provider-cost ledger.
**Impact:** Incident reconstruction, spend reconciliation, admin-action accountability, and abuse investigations may lack complete records.
**Required remediation:** Trace all intended writers and readers. If no writers exist, add transaction-safe append-only audit events and provider usage records; prevent secrets and sensitive payloads from entering logs; define retention and access policies.
**Regression tests:** Every privileged action and provider invocation creates one idempotent audit/usage record; failures and retries are represented without duplicating cost.

### NF-AUD-011 — Security scanning coverage is incomplete in the reviewed CI configuration

**Severity:** P2 — Medium  
**Confidence:** Confirmed for the reviewed workflow; repository-wide policy needs verification  
**Area:** Supply-chain / CI security  
**Evidence:**
- `.github/workflows/ai-quality.yml:35-65` installs dependencies with `npm ci --ignore-scripts --no-audit`.
- No Dependabot or CodeQL workflow/configuration was found in the reviewed `.github` tree.
**Impact:** The normal quality workflow does not perform npm advisory auditing and no repository-local automated code-scanning workflow was identified. This does not prove the GitHub account has no external security policy.
**Required remediation:** Add a separate controlled dependency/security scan (lockfile audit, secret scanning, CodeQL or equivalent) with documented triage and pinned actions. Do not make normal builds depend on unreviewed dependency updates.
**Regression tests:** CI must fail or create a tracked alert for high/critical dependency advisories and detected committed secrets; verify scanning runs on PRs and default branch.

### NF-AUD-012 — Existing staging audit document is stale relative to current main

**Severity:** P2 — Medium  
**Confidence:** Confirmed  
**Area:** Audit evidence / operational documentation  
**Evidence:**
- `docs/STAGING_MIGRATION_RECONCILIATION_AUDIT_2026-11-27.md` references an older Phase 0 branch and a 35-file migration manifest.
- Current `main` at the audited SHA has 36 approved migration files and the current staging snapshot described in NF-AUD-006.
**Impact:** Operators may rely on outdated migration counts, branch provenance, or reconciliation status.
**Required remediation:** Preserve the historical report as a dated snapshot. Add a current dated addendum or superseding report after the full migration-effects audit; do not rewrite historical evidence or infer that an older rehearsal applies to current main.

## 4. Positive controls verified

The following controls were visible in the reviewed source. They should be preserved during remediation:

- Project-secret values have a separate encrypted storage path; do not weaken it when adding message redaction.
- Customer-facing project queries commonly join through the authenticated Telegram customer identity.
- AI jobs are tied to approved spec versions; worker completion uses transaction/attempt ownership checks and rejects stale attempts.
- Release candidate creation verifies approved spec/design state and approval records; release artifacts are hashed and protected against mutation.
- Product-engine privileged dispatch re-checks the project/tenant tuple at the service boundary and checks declared privileged actions.
- Product-engine runtime readiness fails closed unless implementation, acceptance evidence, and adapter readiness are all present.
- The Universal Factory Orchestrator is currently dry-run only and does not permit dispatch or side effects.

## 5. Ordered remediation plan

| Order | Findings | Work package | Gate |
|---:|---|---|---|
| 1 | NF-AUD-004, NF-AUD-005 | Disable/repair unsafe bootstrap workflow; define least-privilege role matrix | No DB write workflow until preflight and disposable rehearsal pass |
| 2 | NF-AUD-003 | Deterministic secret detection/redaction before persistence and AI | Secret-leak regression suite passes |
| 3 | NF-AUD-001, NF-AUD-002 | Mandatory central plan and plan-bound customer approval | Fallback/approval/plan-guard regression passes; actual worker execution and customer-visible plan binding still need verification |
| 4 | NF-AUD-006 | Full migration effects reconciliation and staging preflight | Disposable child-branch rehearsal; separate approval for staging |
| 5 | NF-AUD-008, NF-AUD-010 | AI metering, budgets, audit events | Atomic quota and audit tests pass |
| 6 | NF-AUD-007 | One shared capability execution vertical slice | Accepted capability end-to-end proof; no provider enablement by default |
| 7 | NF-AUD-009, NF-AUD-011, NF-AUD-012 | Authorization hardening, security scanning, evidence freshness | CI/security checks and updated evidence |

## 6. PR #124 disposition at initial baseline (historical snapshot)

At the initial audit baseline, PR #124 was open and its reported CI checks had passed. It was later closed without merging because its conditional guard was weaker than the current-main implementation described in Section 1A. This section preserves the original review rationale only; it is not a statement that PR #124 remains open or should be merged.

## 7. Explicit execution boundary

This register is documentation and prioritization only. It does not authorize:
- Neon DDL, DML, GRANT, migration execution, or data cleanup;
- Cloudflare Worker deployment, route/webhook registration, or secret changes;
- provider activation, AI paid-plan changes, or customer-facing dispatch;
- production deployment or direct changes to `main`.

All remediation must use isolated branches and PRs. Database changes require a separate disposable-branch rehearsal and explicit approval before any write to staging.


## 1B. Security remediation follow-up (2026-12-02)

This addendum records the current PR/CI evidence for NF-AUD-003. It is a status update, not an independent security sign-off and not authorization to merge or deploy.

- PR #140 (secret-redaction integration with atomic customer approval) remains open and in Draft; it has no submitted review or discussion comments in the checked GitHub review/comment lists.
- PR #141, stacked on PR #140, closes the previously identified legacy direct-AI-pipeline redaction gap in the ANALYST, DESIGNER, BUILDER, and FIXER provider boundaries. It also redacts provider output and the FIXER provider-exception message before repair metadata is retained.
- PR #141 head at this check: `073aa238edc9d6d29dd8d6ee7d619bab8cabc042`.
- Workflow run [46780885718](https://github.com/bashkhk44-design/NEURAL-FACTORY/actions/runs/46780885718) completed successfully on that head: sandbox integration, AI quality on Node 22, AI quality on Node 24, and isolated PostgreSQL integration all succeeded.
- PR #141 remains open and Draft. No submitted review or discussion comments were present in the checked GitHub review/comment lists.
- The evidence supports that the added regression suite and isolated PostgreSQL workflow passed. It does not establish an independent security review, production deployment, real provider dispatch, or that all historical data has been remediated.

**NF-AUD-003 disposition: remediation implemented in proposed PRs and CI-validated; finding remains OPEN pending independent security review and explicit merge authorization for the stacked PR chain (#140/#141).** Do not mark the finding closed solely because CI passed.

No Neon DDL/DML/GRANT/migration, Cloudflare deployment, provider activation, production dispatch, or direct-main change was performed as part of this follow-up.


## 1C. Current-main verification update (2026-12-10, after PR #149)

This update supersedes earlier PR-state statements in this register where they conflict with the verified state below. It records repository state only; it is not merge, deployment, database, or production authorization.

- Current `main`: `2af7974a3a941b9e3eda669fcf8aeaa3cc03aea7`.
- PR #146 is now merged. Its fail-closed missing migration-ledger guard is part of `main`; the earlier statement that it was validated but unmerged is historical and no longer current.
- PR #149 is now merged. It adds the auditable customer project estimate contract, Telegram integration, cost ownership rules (AI provider usage is factory-paid), missing-requirement/assumption/risk rendering, duplicate cost-item rejection, and regression tests. Its merge commit is the current `main` SHA above. Its CI was verified green before merge.
- PR #147 and #148 remain open and unmerged; they are the current audit-register and master-tracker documentation proposals. Their earlier contents predate #146/#149 merge completion and require this update to be read as the latest status.
- PR #136 and #125 both add the same audit-register file path. Preserve unique historical findings, but do not merge both copies. Prefer one canonical refreshed register after reconciling their unique content with #147.
- PR #46 is a historical tracker proposal based on the 2026-11-26 repository state. Preserve its inventory and comparison evidence; do not treat its old counts or baseline as current.
- PR #44 remains open/Draft and is not safe to merge wholesale. Its migration/bootstrap/reconciliation changes require independent current-main review and fresh read-only target-safety verification. No migration or apply path may be run against shared Staging.
- PR #45 remains open/Draft and is stacked on #44. Its read-only preflight ideas may be valuable, but its branch must be reconciled against current `main` and separated from unsafe or obsolete stacked changes before adoption.
- The remaining audit conclusion is unchanged: merged code and green CI do not establish an operational end-to-end factory. Capability execution, persistent hosted workers/queues, recovery, build/test/fix, and delivery still require isolated end-to-end evidence.

No Neon DDL/DML/GRANT/migration, Cloudflare change, secret change, provider activation, production dispatch, or deployment was performed for this update.
