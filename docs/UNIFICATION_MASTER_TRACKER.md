# NEURAL-FACTORY — Unification Master Tracker

> **Purpose:** The single durable record for reconciling all work from the legacy `BOSS-WHATSAPP-BOT` repository into `NEURAL-FACTORY`, without losing history, duplicating completed work, or declaring completion without evidence.
>
> **Operating rule:** Execute → Verify → Document → Save to GitHub → Read back and verify the save → Only then proceed to the next phase.
>
> **Status vocabulary:** `NOT_STARTED`, `IN_PROGRESS`, `BLOCKED`, `VERIFIED`, `ACCEPTED`. A phase is not `VERIFIED` merely because code exists or a PR is mergeable.

## 1. Project identity and repository policy

- **Canonical destination repository:** `bashkhk44-design/NEURAL-FACTORY`
- **Legacy source repository:** `bashkhk44-design/BOSS-WHATSAPP-BOT`
- Do not create a third repository.
- Preserve the legacy repository, branches, tags, PRs, commits, and files as historical recovery sources.
- Do not force-merge, delete branches, overwrite source history, or bulk-merge unreviewed PRs.
- Do not treat a file's presence as proof that its feature is integrated or operational.
- Do not deploy, change production secrets, enable production Telegram webhooks, or apply shared/production database migrations without separate explicit approval.
- PR #44 requires its own explicit merge approval; approval to merge another PR does not authorize #44.


## 1A. Mandatory phase-gate rule (owner instruction — 2026-11-26)

This rule overrides any conversational request to "continue" or "تابع":

- **Never start, execute, or partially enter Phase N+1 while Phase N is not fully completed and VERIFIED.**
- A request such as "continue" means continue the current phase only. It is not permission to skip, waive, or downgrade an exit criterion.
- A phase remains IN_PROGRESS or BLOCKED while even one material item, evidence check, test, documentation update, GitHub save, or read-back verification required by its exit criteria remains outstanding.
- Before closing a phase: satisfy every exit criterion; record exact evidence and unresolved limitations; save the updated tracker/inventory to GitHub; read the saved files back from GitHub; verify the saved contents and commit SHA; only then mark the phase VERIFIED.
- If a check cannot be completed, record it as an explicit blocker and remain in the same phase. Do not silently defer it to a later phase.
- This gate applies even if the user repeatedly says "تابع". The assistant must keep working inside the current phase until its exit criteria are met. No convenience, time pressure, or apparent progress overrides this rule.

## 1B. Current repository and factory status refresh (2026-12-10)

This addendum refreshes the repository state without rewriting or deleting the historical 2026-11-26 recovery inventory below. The inventory, branch counts, and old PR counts remain point-in-time historical evidence only.

### Current canonical baseline

- Repository: `bashkhk44-design/NEURAL-FACTORY`.
- Current `main`: `ec36fc548c085b364309a8352e487a6fda654a61`.
- Latest validated-but-unmerged migration-ledger guard: PR #146, head `5fbef980ea065f8307a4fe1a8bea5de939763eda`.
- PR #146 CI runs #48421915268 (pull_request) and #48421907078 (push) passed AI Suite Quality Node 22, AI Suite Quality Node 24, sandbox-integration, and database-migration. No Neon write or deployment was performed. The PR remains open; no merge is implied by these test results.

### Current open PR inventory

The initial open-PR inventory, captured before the two documentation refresh PRs were opened, returned #146, #136, #125, #46, #45, and #44. The audit-register refresh is proposed in PR #147; this tracker refresh is proposed in PR #148. Both documentation PRs remain open and unmerged.

- #147: current-main audit-register refresh, documentation-only, head `d30bd05c5eef5730e8b8df2314895b32cb670cd2`; read-back verified. It is the proposed current audit-register source.
- #146: migration-ledger missing-schema guard; CI passed on its current head, but it is not in main.
- #136 and #125: both add the same audit-register path. #136 is the more complete historical audit; #125 is the shorter duplicate. Neither is merged. Keep one canonical version; do not merge both.
- #44 and #45: old, stacked migration-hardening proposals. #44 is 50 commits ahead / 271 behind main; #45 is 80 ahead / 271 behind and is stacked on #44. Preserve history; do not merge either wholesale.
- #46: this tracker branch is 89 commits ahead / 269 behind main. Its 2026-11-26 baseline and PR inventory are historical. This addendum is a proposed refresh; it does not make the old branch mergeable or authorize a merge.

PRs #137 and #140–#145 are merged. PRs #138 and #139 are closed unmerged; their historical state must not be reported as currently open.

### Factory readiness gates (current review)

The Universal Factory Orchestrator remains the agreed architecture: one central planning and approval brain, reusable capabilities, and AI Builder for unsupported work. The following are not yet proven complete:

1. Customer-facing plan does not yet provide a complete structured estimate of AI usage by provider, infrastructure costs, human/technical resources, duration by phase, and contingency.
2. Capability registry/readiness exists, but capability selection is not yet proven to invoke a real authorized execution dispatcher end-to-end.
3. Durable jobs, lease/heartbeat, and outbox code/tests exist, but persistent worker and queue consumer operation in the correct hosted staging environment is not established.
4. The current end-to-end customer journey test stops at dry-run plan approval; it does not prove build, test, fix, deploy-preflight, and delivery in one run.
5. Fresh read-only Neon/Staging isolation, roles, schema parity, and live Cloudflare queue bindings remain to be verified. No DDL, DML, GRANT, migration, secret change, hosting change, or deployment is authorized here.

### Phase gate

Do not mark factory readiness or advance a gate based solely on file presence or CI unit coverage. Record evidence for the actual running path, preserve unresolved blockers, and keep production and hosted database changes behind separate explicit approval.

## 2. Baseline snapshot

Last verified repository baseline when this tracker was bootstrapped:

| Item | Value |
|---|---|
| Destination default branch | `main` |
| Destination baseline commit | `5f6855050bca2f8009ca99d6f469cb875f819071` |
| Baseline commit | Merge PR #43 |
| Baseline timestamp | `2026-11-26T00:17:02Z` |
| Tracker branch | `docs/unification-master-tracker-2026-11-26` |
| Tracker bootstrap base | `5f6855050bca2f8009ca99d6f469cb875f819071` |
| Legacy default branch baseline | `5c7ed85639cd37fcb6e1a317643efaafc265f502` |

**Important:** This is a point-in-time baseline, not proof that repository reconciliation is complete. Refresh both repositories' default-branch SHAs and all relevant branch/PR heads at the start of Phase 1.

### Known destination PRs requiring renewed inspection

| PR | Known purpose | Known state at last review | Required handling |
|---|---|---|---|
| #10 | Factory ownership, AI job fencing, migration integrity, runtime controls | Draft; previously dirty against an older main snapshot | Recompare against current main; inspect changes and dependencies; do not merge as-is |
| #11 | Durable AI worker and customer clarification lifecycle | Draft; stacked/dependent work | Recompare against current main; inspect overlap with #10 and old-repo work |
| #12 | Product engine kernel and nine workflow contracts | Draft; large port from legacy repository | Audit file-by-file and feature-by-feature; do not bulk-merge |
| #43 | Legacy migration safety and nine-engine scope | Merged; merge commit `5f6855050bca2f8009ca99d6f469cb875f819071` | Already part of baseline; verify its delivered scope during audit |
| #44 | Historical Games migration checksums and reconciliation safeguards | Draft; previously clean after retargeting main | Review separately; do not merge without explicit owner approval |

Known legacy-repository PR workstreams to include in the audit (not an exhaustive list): #194, #195, #196, #197, #198, #199, #201, #202. Discover all other relevant open, closed, merged, and abandoned branches/PRs before concluding the inventory.

## 2A. Phase 1 initial repository snapshot (2026-11-26)

A recovery inventory was saved at [UNIFICATION_REPOSITORY_INVENTORY_2026-11-26.md](UNIFICATION_REPOSITORY_INVENTORY_2026-11-26.md) on this same branch.

| Repository | Default branch SHA | Branches | PRs (all states) | Open PRs | Closed PRs | Merged PRs |
|---|---|---:|---:|---:|---:|---:|
| NEURAL-FACTORY | `5f6855050bca2f8009ca99d6f469cb875f819071` | 52 | 46 | 17 | 29 | 25 |
| BOSS-WHATSAPP-BOT | `5c7ed85639cd37fcb6e1a317643efaafc265f502` | 217 | 186 | 62 | 124 | 117 |

Additional observations:
- All 17 open PRs in NEURAL-FACTORY were drafts in this snapshot.
- The legacy repository has 62 open PRs, including 47 drafts; its open work is not represented by its `main` branch alone.
- Legacy `main` was at `5c7ed85639cd37fcb6e1a317643efaafc265f502` (commit dated 2026-11-22), while repository metadata showed a later push on 2026-11-25. Therefore, relevant work exists on branches beyond legacy `main`.
- Branch and PR names/SHAs and all PR head/base relationships are preserved in the recovery inventory file.
- Refreshed `git/matching-refs/tags/` checks returned empty arrays for both repositories. The refreshed ruleset check found zero destination rulesets and two active legacy rulesets (`protect-main`, `protect-staging`); classic branch-protection reads returned HTTP 403 for both repositories.

**Historical Phase 1 snapshot (before ruleset creation): BLOCKED pending protection verification.** This state is superseded by the verified protection follow-up and complete REST inventory snapshot recorded below. The refreshed destination inventory has 53 branches and 47 PRs (18 open, 29 closed, 25 merged; 17 open drafts); legacy remains at 217 branches and 186 PRs (62 open, 124 closed, 117 merged; 47 open drafts). Both repositories returned no tag refs. Legacy exposes active `protect-main` and `protect-staging` rulesets; destination exposes zero repository rulesets. Classic branch-protection reads return HTTP 403 for both repositories, so classic protection cannot be confirmed. No protection settings were changed.

## 3. The 13 execution phases

Each phase must have its own evidence and completion record in Section 4. Do not start the next phase until the current phase's exit criteria are met and its record is saved and read back.

### Phase 1 — Protect repositories and establish the source-of-truth snapshot
**Status: VERIFIED**

**Final verification evidence (2026-11-26):**
- PR #46 head `3cb676e46c7c79025e9c1fa7c6b5ecd6210aca49` was checked by workflow run `45742121498`; the run completed with conclusion `success`.
- All four required jobs passed on that exact head: `database-migration`, `ai-quality (22)`, `ai-quality (24)`, and `sandbox-integration`; no failed steps were reported.
- Destination ruleset `protect-main` ID `28126265` was REST-confirmed Active on `main`, with deletion restriction, non-fast-forward blocking, PR-before-merge, and all four required checks; bypass list empty. The legacy rulesets and their scopes are recorded in the recovery inventory.
- The recovery inventory was read back from GitHub at the same PR head (blob SHA `20931f8221a74fa56475969ac21b747d9c4c97b5`). It records all 53 destination and 217 legacy branch heads, complete PR totals and all 18 open destination PRs, plus the protection evidence and tag-ref caveat.
- The tracker was read back from GitHub at the same PR head (blob SHA `0b8b53b1076c935e4821c884d2a97dace7d64a82`). No destructive repository, database, Cloudflare, secret, webhook, or deployment changes were made.
- The Phase 1 exit criteria are satisfied. PR #46 remains open, draft, and unmerged; CI success does not authorize merging.


- Refresh default branch names and SHAs for both repositories.
- Inventory branches, tags, open/closed/merged PRs, and relevant commits in both repositories.
- Identify active, stale, divergent, stacked, and unmerged work.
- Record recovery references for all material source branches and PR heads.
- Confirm no destructive changes are needed.
- Do not merge PRs, delete branches, change databases, alter Cloudflare, or deploy.

**Exit criteria:** A dated, reproducible baseline and recovery inventory exists, with exact SHAs and links.

### Phase 2 — Full repository and feature comparison
**Status: IN_PROGRESS — owner authorized 2026-11-26**

- Phase 1 is VERIFIED and the owner explicitly authorized Phase 2 on 2026-11-26. Resume the preserved Phase 2 audit records below; do not merge PRs or change infrastructure as part of this authorization.
- Compare complete recursive file trees and blob SHAs.
- Compare contents where paths match but blob SHAs differ.
- Audit source branches and PRs, not only the legacy default branch.
- Inspect factory kernel, registry, contracts, nine engines, AI pipeline, workers, Telegram intake/conversations, database/migrations, security, tests, CI, infrastructure, and deployment.
- Classify every material feature as: complete in destination; partial in destination; source-only; duplicate/conflicting; or unverified.
- Link each gap to exact source branch, PR, commit, and file evidence.

**Exit criteria:** A feature-level gap matrix covers all material work discovered in Phase 1. File-name overlap alone is not accepted as feature parity.

### Phase 3 — Build the migration ledger and dependency plan
**Status: NOT_STARTED**

- Create a durable item-by-item migration ledger.
- Map each source feature to its destination implementation or required action.
- Identify dependencies, overlaps, conflicts, and sequencing constraints.
- Mark work that is already complete and must not be rebuilt.
- Define safe migration batches and rollback/recovery references.
- Explicitly assess destination PRs #10, #11, #12, #44 against the current main and legacy source work.

**Exit criteria:** Every material item has a disposition, source evidence, destination location (if present), and next action.

### Phase 4 — Port missing legacy work into the canonical repository
**Status: NOT_STARTED**

- Port only items proven missing or incomplete by the ledger.
- Preserve attribution and source commit/PR references.
- Resolve semantic conflicts instead of blindly copying files.
- Avoid duplicate implementations.
- Create reviewable, dependency-ordered PRs.
- Run focused tests after each migration batch.
- Keep legacy branches and source repository intact.

**Exit criteria:** All required source work is represented in the destination or explicitly dispositioned with a documented reason; migration PRs have evidence and test results.

### Phase 5 — Unify the factory kernel and shared foundations
**Status: NOT_STARTED**

- Unify Product Engine Kernel, registry, and shared workflow contracts.
- Unify project/product lifecycle and tenant/bot ownership.
- Unify authorization for approval, execution, and deployment.
- Unify durable jobs, workers, leases, fencing, retries, and recovery.
- Unify event/result recording and error handling.
- Remove or justify competing legacy/new paths.
- Verify all engines consume the same shared contracts.

**Exit criteria:** One coherent, documented foundation is used by the factory; no unexplained parallel or bypass path remains.

### Phase 6 — Bring all nine engines to the same engineering standard
**Status: NOT_STARTED**

Active engines: Media, Topups, Store, Restaurant, Booking, Services, Support, Payments, Custom.

For each engine verify contracts, registry integration, lifecycle, ownership/authorization, persistence, workers, retries/recovery, errors, unit tests, and integration tests.

Special checks:
- Topups: fulfilment, settlement, failure recovery, and reconciliation.
- Store: checkout, payment state, fulfilment, and atomicity.
- Payments: provider/webhook integration, signature verification, tenant resolution, and settlement-to-fulfilment wiring.
- Support and Custom: complete customer journeys.
- Media: complete product creation and runtime workflow.

Games remains retired/not an active engine unless the owner explicitly changes that decision. Historical Games migrations must be preserved safely.

**Exit criteria:** Each of the nine engines has a completed evidence-backed acceptance record against the same standard.

### Phase 7 — Complete the AI pipeline and durable workers
**Status: NOT_STARTED**

Pipeline: ANALYST → DESIGNER → BUILDER → TESTER → FIXER → DEPLOYER.

- Define and validate input/output contracts for each stage.
- Connect stage outputs to subsequent stages.
- Require structured analyst readiness and clarification when requirements are incomplete.
- Persist jobs and stage state durably.
- Implement heartbeat, leases, fencing, retry, idempotency, and recovery.
- Prevent stale workers from overwriting newer results.
- Record outcomes, failures, and stage history.
- Keep paid AI providers opt-in; do not assume a paid provider or budget.

**Exit criteria:** The pipeline completes and resumes jobs safely, with tests for stage failures, retries, duplicate delivery, and worker interruption.

### Phase 8 — Complete Telegram customer intake and end-to-end customer journey
**Status: NOT_STARTED**

- Receive customer requests through Telegram.
- Ask one question at a time and persist each answer.
- Support clarification, correction, and resumption.
- Select the correct product/engine.
- Produce a structured specification and obtain customer approval before execution.
- Dispatch approved work to durable jobs and workers.
- Connect polling/webhook handlers, conversation controller, repository, outbox, and result notifications.
- Notify the customer of progress and final result.
- Enforce tenant isolation, token security, idempotency, cancellation, and recovery.

Required lifecycle states: `collecting_requirements`, `spec_approved`, `completed`, `cancelled`.

**Exit criteria:** A real Staging Telegram test proves the complete journey from first customer message through approved build and result notification. Mocks alone do not satisfy this phase.

### Phase 9 — Complete administration and operational management
**Status: NOT_STARTED**

- Complete bot, project, and customer management.
- Complete roles, permissions, and ownership checks.
- Complete status, metrics, logs, and error visibility.
- Support pause/resume/retry/recovery operations.
- Complete factory settings and operational controls.
- Keep the admin dashboard optional as previously agreed; backend APIs and a dashboard are distinct deliverables.

**Exit criteria:** Authorized owner/operator workflows manage projects and bots through real services, not placeholder UI.

### Phase 10 — Security and database integrity review
**Status: NOT_STARTED**

- Review migration ordering, historical checksums, ownership, and schema compatibility.
- Review tenant isolation and data access controls.
- Review bot-token/secret encryption and secret handling.
- Review webhook authentication, request limits, idempotency, SQL safety, and database role privileges.
- Review database-target guards and prohibit unsafe fallback.
- Run local/read-only checks without contacting shared Neon from local tests.
- Do not execute shared or production migrations in this phase.

**Exit criteria:** Security/database findings are documented, critical findings are fixed, and any shared database write has a separate reviewed plan and explicit approval.

### Phase 11 — Full automated test and E2E gate
**Status: NOT_STARTED**

- Run `node --check`, `npm test`, contract tests, integration tests, worker/recovery tests, engine tests, and security tests.
- Test duplicate delivery, stale workers, interruption, retries, and resumption.
- Test all nine engines.
- Test the complete customer journey.
- Verify required GitHub Actions checks are green.
- Fix root causes; do not hide failures by weakening or disabling tests.
- Keep local tests isolated from Neon unless separately authorized.

**Exit criteria:** Required CI is green and E2E evidence demonstrates the complete factory workflow; report pass/fail/skipped counts and remaining limitations.

### Phase 12 — Staging acceptance
**Status: NOT_STARTED**

- Review the exact candidate commit and environment configuration.
- Verify Cloudflare Worker, Hyperdrive, Neon connectivity, secrets configuration, and Telegram mode.
- Test actual Telegram traffic on Staging.
- Test intake, approval, job dispatch, engine execution, result delivery, recovery, and operational logs.
- Record evidence for each acceptance test.

Do not enable production webhooks, change production secrets, deploy production, or apply shared migrations.

**Exit criteria:** Staging acceptance is passed with real end-to-end evidence, not only a health endpoint.

### Phase 13 — Production release and operational handover
**Status: NOT_STARTED**

Start only after Phases 1–12 are accepted.

- Freeze and identify the release commit.
- Review all release changes and required CI.
- Prepare and verify rollback procedure.
- Review production infrastructure, secrets, database migration plan, and permissions.
- Obtain separate explicit approval for production migrations and Telegram activation.
- Deploy in a controlled sequence.
- Verify real Telegram customer request-to-delivery workflow.
- Monitor workers, errors, jobs, and customer outcomes.
- Record operational URLs, maintenance, recovery, and ownership procedures.

**Exit criteria:** Production operation is verified with a successful real customer workflow, monitoring, and a tested/available rollback path.

## 4. Phase execution log

Update this section immediately after each phase. Never overwrite prior evidence; append dated entries.

| Phase | Status | Started | Completed | Evidence / PR / commit | Remaining blockers |
|---|---|---|---|---|---|
| 1. Baseline and protection | VERIFIED | 2026-11-26 | 2026-11-26 | [Complete recovery inventory](UNIFICATION_REPOSITORY_INVENTORY_2026-11-26.md), active destination ruleset read-back, and successful four-job CI run `45742121498` on PR #46 head `3cb676e46c7c79025e9c1fa7c6b5ecd6210aca49` | No Phase 1 blockers remain; PR #46 merge remains a separate owner decision |
| 2. Repository comparison | BLOCKED | 2026-11-26 | — | Earlier Phase 2 audits are preserved in this tracker; [PR #47](https://github.com/bashkhk44-design/NEURAL-FACTORY/pull/47) is open and unmerged, parked pending Phase 1 gate | Resume only after Phase 1 is VERIFIED; then finish feature-level parity and source-branch reconciliation |
| 3. Migration ledger | NOT_STARTED | — | — | — | Depends on Phase 2 |
| 4. Port missing work | NOT_STARTED | — | — | — | Depends on Phase 3 |
| 5. Shared kernel | NOT_STARTED | — | — | — | Depends on Phases 3–4 |
| 6. Nine engines | NOT_STARTED | — | — | — | Depends on shared contracts |
| 7. AI pipeline/workers | NOT_STARTED | — | — | — | Depends on kernel/contracts |
| 8. Telegram customer journey | NOT_STARTED | — | — | — | Depends on workers and engines |
| 9. Administration | NOT_STARTED | — | — | — | Depends on core lifecycle |
| 10. Security/database | NOT_STARTED | — | — | — | No shared writes without approval |
| 11. Tests/E2E | NOT_STARTED | — | — | — | Depends on implementation |
| 12. Staging acceptance | NOT_STARTED | — | — | — | Depends on all prior gates |
| 13. Production release | NOT_STARTED | — | — | — | Explicit release approval required |


### Phase 2 progress record — additional legacy PR audits (2026-11-26)

- Audited 56 additional legacy PR-specific changed-file lists across batches 2 and 3; exact per-PR path counts and candidate missing paths are in the recovery inventory.
- Scope included nine-engine records/runtime, customer Telegram webhook/queue transport, AI privacy/skills/knowledge, deployment targets and secrets, platform worker/notification delivery, conversation contracts/outbox fencing, ownership/authorization, migration/TLS workflows, and staging/Cloudflare checks.
- Findings are triage evidence only. Same-path presence does not prove content parity; absent paths do not prove a feature is missing until semantic mapping is complete.
- Candidate workstreams requiring behavior-level review include AI skills/knowledge/consent (#145–#148, #152), customer webhook transport (#128, #176, #178, #194), deployment approval/artifacts (#141, #142), platform runtime/outbox (#129, #130, #134), engine contracts/action boundaries (#183–#186), and migration safety (#98–#104, #131–#133, #149–#151, #177, #182, #187).
- No application code or shared infrastructure was changed; no PR was merged and no branch was deleted.
- **Phase 2 remains IN_PROGRESS.** Do not start Phase 3 until all material legacy branches/PRs are triaged, candidate features are mapped to destination behavior/tests, and the Phase 2 exit criteria are met and read-back verified.


### Phase 2 progress record — semantic review of candidate gaps (2026-11-26)

- Reviewed source policy documents for legacy AI PRs #147, #148, and #152 and verified the destination main tree for corresponding modules. AI skill registry/runtime, customer-support handler, project-knowledge adapter, privacy memory, and external-processing consent modules are absent by path, and no equivalent was located in the destination tree during this pass.
- Confirmed the old AI skill/knowledge PRs explicitly describe themselves as foundations/contracts without production customer-bot integration; #152 adds a consent store/gate but no Telegram consent UI. These are candidate unintegrated capabilities, not proven completed features.
- Compared legacy deployment PR #142's approved target/secrets/worker-artifact modules with current destination release/preflight/sandbox modules. Several core legacy modules and migration are absent by path; parity is not established.
- Inspected destination customer Telegram composition: current worker/update-handler/conversation-runtime architecture differs from legacy #194's customer webhook worker and Telegram conversation runtime files. Polling and queued update processing are evidenced, but the full webhook ingress-to-result lifecycle and both transport modes are not yet proven end-to-end.
- Detailed findings and safe dispositions are recorded in the repository inventory.
- No application code or shared infrastructure was changed; no PR was merged and no branch was deleted.
- **Phase 2 remains IN_PROGRESS.** Do not enter Phase 3 until all candidate gaps have an explicit retain/redesign/retire disposition and required behavior/test evidence, and remaining source history has been reconciled.
## 5. Required report after every phase

Every phase completion report must include:

1. Phase number, scope, and final status.
2. Exact repository and branch used.
3. Starting and ending commit SHAs.
4. Files/features reviewed or changed.
5. Source branches/PRs/commits referenced.
6. Changes made and why they were necessary.
7. Tests executed and exact pass/fail/skipped counts.
8. CI links and outcomes, where applicable.
9. Items not completed and why.
10. Risks, blockers, and approvals still required.
11. The next phase and its precise entry conditions.

The report must be committed to GitHub and then read back from GitHub to verify persistence before proceeding. If saving or read-back verification fails, stop and report the failure; do not mark the phase complete or start the next phase.

## 6. Current execution position

- Tracker document: being established through a reviewable documentation PR.
- Phase 1: VERIFIED. The recovery inventory, destination protection ruleset, and final four-job CI run are verified and read back.
- Phase 2: BLOCKED by the mandatory phase gate. Earlier comparison/audit records are retained; further Phase 2 work is paused until Phase 1 is VERIFIED.
- Phases 3–13: NOT_STARTED.
- Current gate: Phase 1 VERIFIED; Phase 2 remains BLOCKED pending an explicit decision to begin it; Phases 3–13 NOT_STARTED.
- PR #47 contains a proposed application-code change for webhook release authorization; it is open/unmerged and parked. No database, Cloudflare configuration, secret, live webhook, or deployment was changed during this inventory refresh.


### Phase 2 execution log — PR #142 Cloudflare target and secret lifecycle review (2026-11-26)

- Reviewed legacy PR #142 and confirmed its repository status is OPEN / NOT MERGED; treated it as a proposal, not a shipped capability.
- Inspected the legacy Cloudflare target validator/store/Telegram handlers, approved-deployment-secret runner, project-secret manager, and target/approval migration.
- Compared them with destination-main deployment preflight, readiness, release authorization, sandbox, Telegram manager callbacks, and migration inventory.
- Destination has meaningful generic foundations: immutable release artifacts, deployment authorization, generic target/approval validation, isolated preflight, rollback evidence, and required environment-name checks.
- Destination does not yet prove Cloudflare-specific target persistence and validation, target-change approval invalidation, manager setup/approve/revoke controls, or encrypted project-secret storage and approved runtime secret injection. Required environment names are not secret values or a secret-management lifecycle.
- The legacy PR's own dry-run is explicitly non-deploying; it does not call Cloudflare or upload a Worker. Its remaining 68-file scope still needs review.
- Detailed responsibility mapping and safe disposition are recorded in `UNIFICATION_REPOSITORY_INVENTORY_2026-11-26.md`.
- No code, migration, database, secret, Cloudflare configuration, webhook, or deployment was changed. No PR was merged and no branch was deleted.
- **Phase 2 remains IN_PROGRESS.** Continue with the remaining PR #142 files and the ownership/authorization/migration parity audit. Do not enter Phase 3.


### Phase 2 execution log — ownership, AI-job authorization, database bootstrap parity (2026-11-26)

- Corrected the earlier PR #142 secret-storage mapping after deeper inspection: destination `project-db.js` does provide encrypted customer-owned `project_secrets` storage and CRUD/decryption APIs. What remains unproven is the legacy PR's manager-authorized secret lifecycle and approved-release-only deployment secret injection. The inventory now records this correction explicitly.
- Reviewed legacy PRs #100, #125, and #151; all three are OPEN / NOT MERGED in the old repository.
- #100: destination `db.js` and admin-only Telegram callbacks provide a stronger source-level bot-to-approved-project assignment path; test parity still needs proof.
- #125: destination Telegram callbacks are admin-guarded, but `project-ai-jobs.js` lacks the legacy service-level manager identity checks. Internal worker calls require a deliberate trusted-boundary design, not a blind port.
- #151: normal master startup calls read-only `verifyDatabaseSchema()`, and an allowlisted migration runner exists; a callable schema-mutating `initDatabase()` remains and needs caller/maintenance-boundary review.
- Detailed corrections, responsibility mappings, and dispositions are recorded in `UNIFICATION_REPOSITORY_INVENTORY_2026-11-26.md`.
- No code, database, migration, secret, Cloudflare configuration, webhook, or deployment was changed. No PR was merged and no branch was deleted.
- **Phase 2 remains IN_PROGRESS.** Continue the authorization/migration caller audit and remaining PR/branch reconciliation; do not enter Phase 3.


### Phase 2 execution log — legacy PRs #98–#104 and staging migration workflow review (2026-11-26)

- Confirmed legacy PRs #98, #99, #101, #102, #103, and #104 remain OPEN / NOT MERGED.
- Verified destination Worker source/config/tests and checksum-pinned migration runner provide substantial equivalents for Worker boundary validation and migration allowlisting.
- Recorded that optional authenticated `/db-check` and `/db-schema` diagnostic endpoints from #102/#103 are not present in destination main.
- Found a concrete defect in destination `.github/workflows/neon-staging-migrations.yml`: a missing concatenation operator causes a runtime TypeError when the allowlist mismatch diagnostic is constructed. A local isolated Node.js expression check reproduced the TypeError. The old #104 patch adds the operator, but its syntax-only regression test would not catch the runtime failure.
- Found the destination manual bootstrap workflow does not provide the `STAGING_DATABASE_URL` and `STAGING_OWNER_DATABASE_URL` variables required by the current migration runner, and does not pin the expected Neon hostname. It must not be dispatched until reconciled.
- Full evidence and disposition are recorded in `UNIFICATION_REPOSITORY_INVENTORY_2026-11-26.md`.
- No workflow was dispatched; no database, migration, secret, Worker, webhook, or deployment was changed.
- **Phase 2 remains IN_PROGRESS.** Continue the remaining migration/authorization and legacy branch reconciliation; do not enter Phase 3.


### Phase 2 execution log — migration runner and PostgreSQL TLS PR cluster (2026-11-26)

- Confirmed legacy PRs #131, #132, #133, #149, #150, #177, #182, and #187 remain OPEN / NOT MERGED.
- Destination main already has a shared PostgreSQL TLS helper, unit tests, and a stricter checksum-pinned, fail-closed migration runner. These are retained; legacy runner snapshots are not candidates for blind import.
- Found that five direct Neon GitHub workflows still use `rejectUnauthorized: false` and bypass the shared TLS helper. Existing destination TLS tests do not cover those workflow scripts; legacy #149 proposed the missing workflow-level assertion.
- Reconfirmed that the destination staging bootstrap workflow is not safe to dispatch until its Neon target identity, required `STAGING_*` environment variables, and TLS settings are reconciled.
- Legacy #132/#133 notification-outbox migration remains a separate pending semantic comparison.
- Full findings and disposition are recorded in `UNIFICATION_REPOSITORY_INVENTORY_2026-11-26.md`.
- No workflow or migration was dispatched; no database, secret, Cloudflare setting, webhook, or deployment was changed.
- **Phase 2 remains IN_PROGRESS.** Continue the notification/migration schema comparison and remaining legacy branch reconciliation; do not enter Phase 3.


### Phase 2 execution log — legacy project notification outbox comparison (2026-11-26)

- Confirmed legacy PRs #132 and #133 are OPEN / NOT MERGED.
- Compared the legacy project/intake notification outbox and bot-identity update receipts with destination product-engine sessions, update receipts, fenced action outbox, and result-notification outbox.
- Destination has a newer tenant-scoped durable action/result delivery architecture, but the separate intake-bot path still sends clarification messages directly; full project/intake event outbox parity is not proven.
- Recorded the exact schema responsibilities, architecture substitution, and required decision in the repository inventory. Do not port the old migration without an approved destination-native schema design.
- No migration or workflow was dispatched; no database, secret, Cloudflare setting, webhook, or deployment was changed.
- **Phase 2 remains IN_PROGRESS.** Continue remaining legacy PR/branch reconciliation and behavior proof; do not enter Phase 3.


### Phase 2 execution log — legacy engine and Telegram contract cluster #183–#186 (2026-11-26)

- Confirmed legacy PRs #183–#186 remain OPEN / NOT MERGED.
- Compared the legacy action-boundary and adapter-contract proposals with destination action manifests, service/runtime dispatch, adapter conformance tests, and nine engine definitions.
- Counted 42 executable conversation action schemas across the nine active engines; the earlier 38-action baseline predates four additional Store actions.
- Verified all nine destination engine definitions remain `contract_only`; no engine can be declared ready merely because handlers and conversation schemas exist.
- Verified polling worker source constructs the shared product-engine Telegram runtime, trusted server-value resolver, conversation outbox worker, result-notification worker, and injects the runtime into customer bot construction.
- Verified one-question-at-a-time intake, tenant-scoped durable sessions, replay receipts, explicit confirmations, server-owned references, payload validation, and fenced/retryable outbox behavior at source level.
- Kept production webhook-host runtime injection as UNVERIFIED; `telegram-update-handler.js` supports injection, but the actual production host composition was not established in this audit.
- Full responsibility mapping and dispositions are recorded in `UNIFICATION_REPOSITORY_INVENTORY_2026-11-26.md`.
- No code, database, migration, secret, webhook, Cloudflare setting, or deployment was changed.
- **Phase 2 remains IN_PROGRESS.** Continue complete PR/branch inventory and E2E boundary evidence; do not enter Phase 3.


### Phase 2 execution log — orphan legacy branch reconciliation (2026-11-26)

- Enumerated all 217 legacy branches and all 186 PRs across states. Found 34 branch names not used as a PR head ref, representing 33 distinct tip SHAs (one duplicate-tip pair; legacy main is the baseline).
- Compared orphan branch trees against legacy main and destination main. Identified a 50-document Arabic product/commercial governance set on `product-market-foundation` that is absent from destination main; reviewed representative MVP, catalog, acceptance, privacy, terms/SLA, pricing, product-readiness, and go-to-market documents. They are proposals/templates, not approved legal terms, prices, product claims, or evidence of launch. Preserve and review; do not silently drop or publish.
- Reviewed the old staging schema-verification branch and mapped its platform host, webhook registration, migration workflow, bootstrap test, and notification outbox assets against the new split Cloudflare/Node architecture.
- Found a concrete customer webhook wiring gap: ingress queues customer `telegram.update` jobs and a leased handler exists, but the only production platform worker handler map contains master/intake update types. The polling customer worker does not drain this webhook queue. The old branch had a customer webhook worker, but it is not directly compatible with the new conversation runtime.
- Identified repeated validation snapshots and branches with no path-only missing files; semantic comparison of all remaining unique tips/blobs remains incomplete.
- Full branch counts, source manifests, and dispositions are recorded in `UNIFICATION_REPOSITORY_INVENTORY_2026-11-26.md`.
- No branch was deleted/merged/modified; no workflow, migration, database, secret, webhook, Cloudflare configuration, or deployment was changed.
- **Phase 2 remains IN_PROGRESS.** Continue semantic review of remaining orphan branch trees and reconcile the customer webhook worker gap before considering Phase 2 complete. Do not enter Phase 3.


- Inventory correction: the exact 11 path-only absences for `staging/harden-schema-verification` are now listed explicitly in the inventory; the previous duplicated test-path prose is superseded. Count remains 11.

- Inventory correction: `product-market-foundation` contains 49 Markdown documents under `product/` (plus the directory entry), not 50. The 49-path manifest was cross-checked against the source tree.


### Phase 2 execution log — customer webhook authorization boundary

- Deepened the orphan customer-webhook worker comparison. Destination webhook ingress enqueues `telegram.update`, and a leased handler exists, but the production worker handler map only consumes master/intake updates; the polling customer worker does not consume this queue.
- Found an additional security-sensitive difference: the legacy webhook handler checked project status, latest approved spec, approved release candidate, and deployment authorization before handling. The destination webhook handler checks active bot/transport/lease but does not repeat that release-authorization predicate; the polling runtime's periodic authorization check is not called by this handler.
- Current webhook-handler tests cover active bot, transport, leases, and runtime injection but do not prove rejection after release authorization is revoked.
- Mark customer webhook transport BLOCKED pending destination-native queue consumer, current release authorization enforcement, and end-to-end negative-path tests. Keep polling as the separately implemented path.
- No code, database, migration, secret, webhook, Cloudflare configuration, or deployment was changed. **Phase 2 remains IN_PROGRESS.**

- Additional evidence: `PLATFORM_BOT_WORKER.md` and `cloudflare/PLATFORM_BOT_WEBHOOK_DESIGN.md` claim a customer `telegram.update` worker path, but inspected production wiring does not substantiate it. Treat this documentation as unverified/stale until the consumer is wired and tested.


### Phase 2 execution log — manager control and health endpoint orphan branches

- Reviewed `feat/manager-distributed-worker-control`: destination main contains the same integration-test path with expanded nine-scenario PostgreSQL coverage, plus broader unit and runtime-management fencing tests. Classified as substantially covered; no old snapshot import needed.
- Reviewed `staging-db-check`: its old health-server integration test is absent. Destination health-server semantics now split liveness (`/healthz`, `/livez`) from readiness (`/health`, `/readyz`); no direct health-server test exists in the inspected destination tree. Record as a test gap requiring a later authorized test task.
- No source or infrastructure changes were made. **Phase 2 remains IN_PROGRESS.**


### Phase 2 execution log — legacy PR batch #1–#64

- Reviewed metadata for legacy PRs #1–#64: 62 merged, 2 closed without merge (#11 durable queue foundation and #13 Termux worker test kit).
- Compared the two unmerged PRs against destination main: every changed path is present; destination queue/worker code has stronger job-type allowlisting, ordering, heartbeat/fencing, shutdown, and recovery; the Termux test guide/script is present with explicit staging-only safeguards.
- Mapped early PR families for AI intake/pipeline, sandbox/dependency verification, release/deployment safety, queue lifecycle, startup/config hardening, PostgreSQL TLS, and webhook validation to current destination modules/tests.
- Retained the already documented residual gaps: Cloudflare-specific target/secret lifecycle, direct-workflow TLS bypass, and webhook queue consumer/release authorization.
- This is a high-level source-level/spot-check pass, not final per-test parity signoff. **Phase 2 remains IN_PROGRESS.**


### Phase 2 execution log — legacy PR batch #65–#86

- Reviewed legacy PRs #65–#86: #65–#85 merged; #86 closed without merge.
- Verified destination webhook request validation, strict update IDs, intake session ownership, private-only admin auth, and distributed command lease/fencing code/tests.
- Verified destination Master/Intake platform webhook architecture, isolated inbox migration, Node worker wiring, Cloudflare edge Worker, staging config and CI assertions.
- Confirmed the old stale Cloudflare deploy workflow was intentionally retired; destination uses a separate manually confirmed staging-only deployment workflow. PR #86's compatibility/config safeguards are covered by current tests.
- Explicitly retained the scope boundary: this platform-bot worker does not consume customer `telegram.update` jobs; the separate customer webhook consumer/release-authorization blocker remains open.
- No code, workflow, database, migration, secret, webhook, Cloudflare setting, or deployment was changed. **Phase 2 remains IN_PROGRESS.**


### Phase 2 execution log — legacy PR batch #87–#96

- Reviewed status and changed-path parity for legacy PRs #87–#96. #88/#91/#94/#96 are not merged (with #91 superseded by #93); #94 remains open and explicitly blocked/dirty.
- Confirmed destination Cloudflare compatibility tests cover the unmerged #86/#87/#89 guard intent; #88 was an explicitly alternate ingress proposal and was not selected.
- Confirmed obsolete deployment workflow removal (#93) is preserved and replaced by a manual staging-only deployment workflow.
- Rechecked the current manual Neon bootstrap workflow against `migrations/runner.js`: required `STAGING_DATABASE_URL` and `STAGING_OWNER_DATABASE_URL` are not provided, and direct pools bypass the shared TLS helper. Keep it undispatched.
- Recorded the missing direct health-server regression test and current endpoint semantic distinction.
- No code, workflow, database, migration, secret, webhook, Cloudflare setting, or deployment was changed. **Phase 2 remains IN_PROGRESS.**


### Phase 2 execution log — merged PR #124 manager authorization parity

- Confirmed legacy PR #124 was merged and provided a service-layer manager identity check across AI jobs, project approvals, release operations, and deployment authorization.
- Destination retains Telegram callback-level `isAdmin` checks but the inspected service functions accept numeric `adminTelegramId` / `telegramUserId` values without verifying the configured manager. The current product-engine owner/staff authorizer is a different boundary.
- Current release/approval tests do not prove rejection of a different numeric manager identity. Mark this as a high-priority security parity gap; design an immutable injected service authorizer rather than copying the old mutable global identity module.
- This is distinct from and broader than the open legacy PR #125 AI-job authorization proposal. **Phase 2 remains IN_PROGRESS.**


### Phase 2 execution log — legacy PR batch #105–#130

- Reviewed the #105–#130 feature family and changed-path parity. Most staging, queue, inbox ordering/atomicity, worker cleanup, and ownership modules have destination equivalents.
- Recorded the current Neon bootstrap workflow mismatch and missing dedicated workflow regression test; do not dispatch the workflow.
- Confirmed merged PR #124's service-layer manager authorization is not preserved by callback-level `isAdmin` alone; this is a high-priority security parity gap. Open #125 is a separate AI-job authorization proposal.
- Recorded open #122's schema-column readiness proposal against destination `verifyDatabaseSchema()`, which currently checks table existence but not ownership columns.
- Reconfirmed open #128 directly proposes the customer webhook consumer that destination main still lacks; its old worker cannot be assumed shipped.
- Classified open #129/#130 as Render-specific singleton/wake-up proposals superseded in part by destination queue leases, while keeping worker availability and queue-age monitoring as operational acceptance requirements.
- No code, workflow, database, migration, secret, webhook, Cloudflare setting, or deployment was changed. **Phase 2 remains IN_PROGRESS.**


### Phase 1 refresh execution record — 2026-11-26

- Refreshed the exact default-branch SHAs for both repositories; both remain unchanged from the initial baseline.
- Re-enumerated all branch and PR pages. Destination: 53 branches, 47 PRs, 18 open, 29 closed, 25 merged, 17 open drafts. Legacy: 217 branches, 186 PRs, 62 open, 124 closed, 117 merged, 47 open drafts.
- Updated the recovery inventory with destination PR #47, its branch/head SHA, and the current PR #46 tracker branch SHA; read-back verification is required after this tracker update.
- Confirmed no tag refs returned for either repository. Legacy has active `protect-main` and `protect-staging` repository rulesets; destination has no repository rulesets.
- Classic branch-protection API reads returned HTTP 403 for both repositories because the GitHub integration lacks access. This does not prove classic protection is absent.
- **Phase 1 remains BLOCKED.** The destination protection state is incomplete at the ruleset layer and classic protection cannot be inspected. Do not modify protection settings without an owner-approved policy.
- **Phase 2 is paused by the mandatory gate.** Prior audit notes and PR #47 remain preserved; PR #47 is open/unmerged and no further work or merge is performed until Phase 1 is VERIFIED.


### Phase 2 execution log — legacy PRs #137–#144 and AI router/deployment hardening

- Reviewed merged #137 notification lease-race fix against destination result-notification fencing. Customer result outbox is covered; general intake/admin notifications still call `notifyAdmin()` directly and lack proven durable retry semantics.
- Found destination staging deployment workflow has manual confirmation and environment gating but no explicit approved-branch/ref check; the proposed #138 guard and its workflow regression test are absent.
- Reviewed open #141 declarative customer-bot config proposal; destination uses engine-based runtime instead. Record as a product capability decision, not a shipped legacy feature.
- Reviewed open #143 AI router security proposal against current source: exported `providers()` returns raw provider keys, input size/timeouts are not bounded, upstream errors are not safely categorized, and no dedicated security tests exist. Mark high-priority hardening gap.
- Reviewed open #144 historical infrastructure baseline; preserve as dated evidence and revalidate acceptance gates rather than copying old Render observations.
- Recorded missing bootstrap/health/workflow regression tests from #135–#140. No code or workflow was changed. **Phase 2 remains IN_PROGRESS.**


### Phase 2 execution log — legacy PRs #161–#176

- Reviewed open 50-team charter, repository ownership map, and control matrix. They define 50 responsibility/workstream units, explicitly not 50 autonomous agents. Preserve for destination-native governance; admin dashboard optional remains the current decision and supersedes the older "core product" dashboard proposal.
- Reviewed health/readiness, chunked webhook, callback guard, and client-status allowlist PRs. Destination callback guards passed a 23-handler source spot-check, but the regression test is absent; chunked no-Content-Length test is absent; direct health-server test is absent.
- Found a confirmed state-machine gap: destination `updateClientProjectStatus()` accepts caller-supplied statuses without the merged #174 allowlist or prior-state constraint. Mark high priority for later authorized code/test correction.
- Reviewed open #176 nine-engine/customer-consumer POC and docs. Nine-engine catalogue and Games retirement match current decisions; all engines remain contract_only. Companion website remains optional; owner dashboard requirement in old docs is superseded by the approved optional-dashboard decision.
- Customer webhook consumer from #176 remains unmerged and is not wired in destination main.
- No code, migration, workflow, secret, webhook, Cloudflare setting, or deployment was changed. **Phase 2 remains IN_PROGRESS.**


### Phase 2 execution log — legacy PRs #178–#187

- Reviewed #178–#187 source proposals against destination records, product registry, migrations, runtime fencing, and tests. All remain open/unmerged in the legacy repository.
- Confirmed destination tenant-scoped product records, idempotency, immutable registry migrations, Games deprecation tombstone, and checksum-pinned migration runner are present.
- Confirmed destination bot runtime lease generations, atomic claim, ownership rechecks, stale-stop fencing, heartbeat failure shutdown, and corresponding tests cover the #179–#181 handoff intent.
- Reconfirmed the five direct Neon workflows still bypass shared TLS verification; the migration runner itself is strict and has full manifest tests.
- Customer webhook handler/docs remain absent by path and the production consumer/release-auth gap remains open.
- No code, migration, workflow, database, secret, webhook, Cloudflare setting, or deployment was changed. **Phase 2 remains IN_PROGRESS.**


### Phase 2 execution log — legacy PRs #188–#202

- Confirmed destination has tenant-scoped durable conversation sessions, 42 action schemas, one-question controller, fenced action/result outboxes, and customer polling runtime composition.
- Confirmed structured analyst readiness and versioned customer clarification are implemented with unit/PostgreSQL tests; stale specs, duplicate updates, and stale AI attempts are rejected.
- Customer webhook consumer/release authorization remains blocked; the handler is not wired to a production `telegram.update` queue worker.
- Identified direct Gemini analyst JSON-extraction tests and selected bootstrap/release-routing E2E tests as remaining gaps. Clarification delivery failures are marked but not automatically retried by a durable dispatcher.
- No code, database, migration, secret, webhook, Cloudflare setting, or deployment was changed. **Phase 2 remains IN_PROGRESS.**


### Phase 2 control update — consolidated gap register

- Added a prioritized register of 25 unresolved findings spanning service authorization, status transitions, AI credential exposure, customer webhook activation, staging branch guards, Neon bootstrap/TLS/migration safety, reliability tests, engine readiness, product governance, and optional product scope.
- Priority A/B findings remain blockers to Phase 2 VERIFIED until corrected or explicitly accepted/retired with evidence and owner decision.
- All nine engines remain `contract_only`; do not equate action schemas or workflow code with customer-ready engines.
- **Phase 2 remains IN_PROGRESS.** No code or infrastructure changes were made.


- Provenance correction: legacy PR #97 is MERGED and introduced the manual Neon staging bootstrap workflow; #96 is a separate closed/unmerged proposal. Destination retains the workflow path but its required STAGING environment variables, hostname pinning, direct-pool TLS, and workflow-level idempotency proof are incomplete. Keep it blocked from dispatch.


### Phase 1 protection follow-up — 2026-11-26

- Owner created the destination GitHub repository ruleset `protect-main`; the saved GitHub page confirms **Active**, target `main` only, and an empty bypass list.
- The agreed protection policy is in place: restrict deletions, require a pull request before merging, require the four status checks (`database-migration`, `ai-quality (22)`, `ai-quality (24)`, `sandbox-integration`), and block force pushes. No required reviewer approval count or up-to-date-branch requirement was added.
- This supersedes the earlier Phase 1 snapshot statement that the destination had zero repository rulesets. The earlier statement remains as historical evidence of the state before the owner created the ruleset.
- Refreshed destination inventory: 53 branches and 47 PRs; the current open-PR search returns 18 open PRs. The saved inventory records 29 closed PRs and 25 merged PRs. Branch-name enumeration independently returned all 53 destination branches.
- Refreshed legacy inventory: branch-name enumeration returned 217 branches across three pages; the current open-PR search returns 62 open PRs. The saved inventory records 186 total PRs (124 closed, 117 merged); those non-open totals and every legacy branch head SHA still need a current full refresh before the inventory can be treated as final.
- Current destination stack checks: PR #42 and #43 are merged; PR #44 remains open/draft on `main`; PR #45 remains open/draft stacked on #44; PR #46 remains open/draft on `main`; PR #47 remains open on `main`. PR #46, #47, and #44 each have all four required CI jobs completed successfully on the inspected heads. These are CI results, not approval to merge.
- The current PR #46 head is `4c58e5b643c6238482ec86544fd7e1e5ca32ffb1`; PR #47 head is `8864bf9b1196979851c30a6319232b9860aa285c`. The recovery inventory now resolves PR #46's self-updating documentation branch from the live PR head instead of freezing a SHA that would become stale with each documentation commit.
- The GitHub branch-search connector returns branch names but not branch head SHAs. Therefore the complete exact-head-SHA refresh across all 53 destination and 217 legacy branches has not yet been established from this pass. The current default-branch SHA is still recorded in the inventory as `5f6855050bca2f8009ca99d6f469cb875f819071`, but a fresh direct ref read is still required.
- No PR was merged, no branch was deleted, and no Neon, Cloudflare, secret, webhook, or deployment setting was changed.
- **Phase 1 remains IN_PROGRESS, not VERIFIED. Phase 2 remains BLOCKED by the mandatory phase gate.**


### Phase 1 complete-inventory refresh — 2026-11-26

- GitHub REST `branches` API returned all **53/53** destination branch heads with SHAs in one page, and all **217/217** legacy branch heads with SHAs across three pages (100 + 100 + 17). Both default-branch refs were independently verified: destination `main` = `5f6855050bca2f8009ca99d6f469cb875f819071`; legacy `main` = `5c7ed85639cd37fcb6e1a317643efaafc265f502`.
- GitHub REST `pulls?state=all` returned the complete PR collections: destination **47 total (18 open, 29 closed, 25 merged, 4 closed unmerged)**; legacy **186 total (62 open, 124 closed, 117 merged, 7 closed unmerged)**.
- The recovery inventory now contains the exact current head SHA for every branch in both repositories, the full PR counts, the list of all 18 open destination PRs with their current head/base refs, and the protection ruleset REST read-back. The inventory was saved and read back successfully.
- Destination ruleset `protect-main` ID `28126265` is REST-confirmed Active, includes only `refs/heads/main`, has no bypass actors, and enforces deletion restriction, non-fast-forward blocking, PR-before-merge, and the four required status checks. It has zero required approving reviews and does not require strict up-to-date branches, as approved.
- The newest documentation/inventory commit is `afc95e5ff5c93a5e4d1e9fa18c1c578a6ae5c8e9` on PR #46. Its fresh CI run `45739050954` was still in progress at the time of this read-back; all four jobs had started but had not yet produced final conclusions.
- Therefore, the original blockers concerning branch head SHA coverage and complete PR totals are closed. **Phase 1 remains IN_PROGRESS solely pending final CI success on the latest PR #46 head and the final phase-gate read-back. Phase 2 remains BLOCKED.**

### Phase 1 CI completion and final read-back — 2026-11-26

- Latest PR #46 head inspected: `78145bc032dec53ac4a5c4596dfe10dfdd8f4454`.
- Workflow run `45739172656` on that exact head completed with all four required jobs successful: `ai-quality (22)`, `ai-quality (24)`, `sandbox-integration`, and `database-migration`. The database job completed all 55 steps successfully, with no failed steps.
- The pull request remains open, draft, and unmerged. CI success is not merge authorization.
- Final GitHub read-back confirmed this tracker file (blob SHA `9cf936e944aac760ba70e66317f7f344a01b03d9`) and the recovery inventory file (blob SHA `ace809454dbdda7317c95b1b8b00455e0dbd7d71`) are present on the PR branch. The inventory records all 53 destination and 217 legacy branch head SHAs, complete PR totals, all 18 open destination PRs, and the destination and legacy ruleset read-backs.
- Inventory caveat retained: the tags collection endpoint was not independently accessible in this pass; earlier matching-refs evidence recorded no tag refs. Treat tag absence as a prior snapshot observation, not a newly confirmed result.
- No PR was merged, no branch was deleted, and no database, Cloudflare, secret, webhook, or deployment setting was changed.
- **Phase 1 remains IN_PROGRESS pending CI and read-back for this final tracker update. Phase 2 remains BLOCKED.**



### Phase 1 closure record — 2026-11-26

- Phase 1 exit criteria were satisfied and the phase record was updated after successful CI and GitHub read-back on PR #46 head `3cb676e46c7c79025e9c1fa7c6b5ecd6210aca49`.
- Workflow run `45742121498`: completed / success; all four required jobs passed.
- Destination ruleset `protect-main` is active and its required protections were REST-read back. Recovery inventory and tracker contents were read back from the same PR head.
- Phase 1 is VERIFIED. Phase 2 remains BLOCKED by the phase gate until separately authorized; no Phase 2 work was started by this update.
- PR #46 remains open, draft, and unmerged. No merge or production-facing change was made.


### Phase 2 restart record — owner authorization (2026-11-26)

- The owner explicitly authorized starting Phase 2 after Phase 1 was VERIFIED.
- Re-opened the full repository/feature comparison using the Phase 1 recovery inventory and the preserved Phase 2 audit trail; Phase 2 is now IN_PROGRESS.
- Fresh inspection of destination PR #47 confirms it is open, unmerged, based on `main` at `5f6855050bca2f8009ca99d6f469cb875f819071`, with head `8864bf9b1196979851c30a6319232b9860aa285c`. Its description explicitly corrects the earlier audit statement: `worker.js` already registers `telegram.update` with `createTelegramUpdateHandler` and composes platform handlers. Therefore, the prior claim that the production queue consumer composition was absent is superseded; the remaining PR #47 scope is the separate current-release authorization predicate and fail-closed regression test.
- PR #47 remains open and unmerged. No PR was merged, no branch was deleted, and no code, database, migration, Cloudflare, secret, webhook, or deployment setting was changed by this restart.
- This is a phase-start record only; it does not satisfy Phase 2's feature-level gap-matrix exit criteria. Continue the comparison and correct all stale findings before Phase 2 can be VERIFIED.


### Phase 2 execution log — refreshed destination PR divergence and webhook consumer correction (2026-11-26)

- Re-fetched destination PR metadata and compared each source branch against current `main` using GitHub compare:
  - PR #10: open/draft/unmerged; 28 commits ahead, 116 behind; 18 changed paths in compare output. It is substantially stale and must not be merged as-is.
  - PR #11: open/draft/unmerged; 62 commits ahead, 116 behind; 33 changed paths. It overlaps the #10 runtime/worker/migration work and requires feature-level reconciliation, not independent merge.
  - PR #12: open/draft/unmerged; 96 commits ahead, 116 behind; 127 changed paths. It is a broad product-engine port and overlaps the newer destination implementation; path presence alone is not proof of parity.
  - PR #44: open/draft/unmerged; 50 commits ahead, 2 behind; 23 changed paths. It contains migration reconciliation, fresh-bootstrap, and customer-journey test work; it remains a separate owner-controlled PR and must not be merged without explicit approval.
- The comparisons establish branch divergence and changed-path scope, not semantic equivalence. Detailed file/feature-level disposition remains outstanding for all four PRs.
- PR #47 head `8864bf9b1196979851c30a6319232b9860aa285c` has workflow run `45734909917` completed successfully. All four required jobs passed: `ai-quality (22)`, `ai-quality (24)`, `database-migration`, and `sandbox-integration`. This is test evidence only, not merge approval.
- PR #47's current-release authorization predicate remains a distinct security gap to review against the live destination implementation and release lifecycle. Its description corrects the prior false statement about the customer queue consumer being absent; `worker.js` already registers `telegram.update` with `createTelegramUpdateHandler` and composes the platform handlers.
- PR #46 documentation update commit `fc06f59eb034814e941288e6ac79b1daf49e52b0` was read back from GitHub successfully (tracker blob `01fb48b6924f14af8eb66fb33ba3b6797f69381a`). Its workflow run `45745487028` was still in progress at the time of inspection; do not claim its latest CI is green until terminal results are read.
- No PR was merged, no branch was deleted, and no source code, database, migration, Cloudflare, secret, webhook, or deployment setting was changed. **Phase 2 remains IN_PROGRESS.**


### Phase 2 comparison report — first evidence-backed pass (2026-11-26)

- Added [`docs/PHASE2_COMPARISON_REPORT_2026-11-26.md`](./PHASE2_COMPARISON_REPORT_2026-11-26.md), based on live PR metadata, paginated changed-file lists, commit comparisons, recursive branch trees and blob SHA comparisons.
- PR #10: 28 ahead / 116 behind; 18 PR paths; branch tree has 167 blobs identical to main, 23 differing, zero branch-only paths. Customer-bot ownership/fencing is present in current main; reconcile deltas only.
- PR #11: 62 ahead / 116 behind; 33 PR paths; 179 identical, 22 differing, zero branch-only paths. Durable AI jobs/retries and persisted intake/clarification flow are present in current main; overlaps PR #10 and must not be merged independently.
- PR #12: 96 ahead / 116 behind; 127 PR paths; 216 identical, 77 differing, zero branch-only paths. Product-engine kernel and nine active engines are present in current main; Games is disabled. No wholesale port is justified.
- PR #44: 50 ahead / 2 behind; 23 PR paths; 343 identical, 16 differing and 7 branch-only paths. The unique paths are fresh bootstrap, write-capable migration reconciler/artifact, and customer-journey/reconciliation tests. Main already has a read-only reconciliation planner. Hold PR #44 for a fresh read-only staging ledger/schema revalidation and migration-order review; do not execute its apply path.
- PR #47: webhook claim lacks the same current-release authorization predicate already checked by polling runtime. Its patch adds approved-spec/release/deployment-authorization checks and a fail-closed test. Treat as a confirmed security gap and patch candidate; do not merge without review.
- Current `worker.js` source confirms composition of Telegram update handling, platform handlers, project-analysis worker and product-engine Telegram runtime. This corrects any prior suggestion that the queue consumer composition itself was missing.
- CI run `45745612652` for PR #46 remained in progress at the last read; three jobs were successful and `database-migration` remained in progress. Do not report PR #46 CI as green until the run reaches a terminal success state.
- Phase 2 remains IN_PROGRESS. The detailed delta review, PR #47 security review, PR #44 staging revalidation and E2E evidence remain outstanding. No PR was merged and no infrastructure or database was changed.


### Phase 2 focused audit follow-up — PRs #10/#11/#12/#44/#47 and fresh Staging read-only snapshot (2026-11-26)

- Re-read current PR metadata and focused mainline implementations. PRs #10/#11/#12 remain open, Draft, unmerged; their prior tree comparisons show zero branch-only paths. No wholesale merge is justified.
- PR #10 disposition remains SUPERSEDED / RECONCILE SELECTED DELTAS ONLY. Main already contains ownership binding, monotonic lease-generation fencing, heartbeat/status ownership checks, serialized bot operations, manager-stop fencing, and AI attempt fencing. Remaining proof: PostgreSQL multi-worker races for claim-vs-claim, stale-generation writes, stop-vs-reclaim, and completion-vs-recovery.
- PR #11 disposition remains SUPERSEDED / RECONCILE SELECTED DELTAS ONLY. Durable AI worker, retries/recovery, persisted intake and clarification answer flow are present in main. Two concrete behavior gaps remain: failed clarification deliveries are not durably retried/recoverable through the pending lookup, and AI admin notifications are best-effort rather than outbox-backed.
- PR #12 disposition remains FEATURE PATHS PRESENT / RECONCILE ONLY DEMONSTRATED MISSING BEHAVIOR. Main contains the product kernel and nine active engine definitions; Games remains disabled. All nine active engines still report contract_only and fail the readiness predicate until implementation, acceptance evidence, and adapters are ready.
- PR #47's webhook authorization patch and stub test are superseded as a test-evidence candidate by PR #51, which contains the same authorization predicate plus PostgreSQL-backed webhook and polling token/authorization tests. PR #51 head 94bdf8096ea3ef40d83fff55af23243ada5ff7f6 was rechecked: Push run 45769404112 and PR run 45769410571 both completed successfully with all four required jobs green. PR #51 remains open/Draft/unmerged; the patch is not in main and no merge is authorized.
- Fresh read-only Neon snapshot: project red-scene-64315357, branch br-royal-credit-be4ws4za, database neondb, role neondb_owner. Ledger = 16 rows; ten artifact checksum entries already exactly match; six historical rows remain NULL and preserved; public base tables = 25. Runtime/release schema columns were read from information_schema. No database writes occurred.
- Reviewed all seven PR #44 branch-only files. Confirmed the branch runner includes 000_neural_factory_core_schema.sql but does not enforce an empty-database precondition before applying it. The SQL alters existing tables and updates project_ai_jobs; the live Staging branch already has 25 tables and a populated 16-row ledger but no 000_neural_factory_core_schema ledger row. This is a concrete HIGH-RISK target-safety blocker. Keep PR #44 on HOLD; never run its runner/reconciler apply/bootstrap against this Staging branch.
- Additional PR #44 hardening required: enforce fresh-target precondition in executable code; add populated-Staging refusal coverage; independently verify schema catalog evidence; preserve all six legacy rows without replay; and guard reconciliation integration tests against non-disposable targets. CI's branch workflow uses disposable local PostgreSQL services, but the integration test itself drops public.schema_migrations during teardown and relies on its configured test URL.
- The updated Phase 2 comparison report was saved on this tracker branch and must be read back with this tracker update before any phase status change.
- No PR was merged; no code, database, migration, Cloudflare, secret, webhook, or deployment setting was changed. **Phase 2 remains IN_PROGRESS.**


## 1C. Verified repository state after PR #149 (2026-12-10)

This is the current status addendum. It supersedes earlier statements in this tracker that conflict with the verified state below; historical inventories remain preserved as snapshots, not current counts.

### Current baseline and completed merges

- Canonical repository: `bashkhk44-design/NEURAL-FACTORY`.
- Current `main`: `2af7974a3a941b9e3eda669fcf8aeaa3cc03aea7`.
- PR #146: merged; fail-closed migration-ledger missing-schema guard is now in `main`.
- PR #149: merged; customer project estimate contract and Telegram integration are now in `main`. The contract records estimate currency, cost items, work plan, labor, AI usage, infrastructure, contingency, risks, assumptions, confirmed and missing requirements, and cost ownership. AI provider costs remain factory-paid. Duplicate cost items are rejected. CI was green before merge.

### Open PR disposition (verified 2026-12-10)

| PR | Current state | Required disposition |
|---:|---|---|
| #147 | Open, non-Draft, mergeable | Keep as canonical audit-register candidate; update current status and reconcile unique findings from #136/#125 before merge. |
| #148 | Open, non-Draft, mergeable | Keep as master-tracker candidate; ensure it reflects #146/#149 merged and preserves all phase gates. |
| #136 | Open, non-Draft, mergeable | Duplicate audit-register path; compare unique historical findings with #147; do not merge both copies. |
| #125 | Open, non-Draft, mergeable | Earlier, shorter duplicate audit-register path; retain any unique evidence only; do not merge alongside #136/#147. |
| #46 | Open, Draft, mergeable | Historical 2026-11-26 tracker/inventory; preserve as evidence, not current execution ledger. |
| #44 | Open, Draft, not mergeable | HOLD. Migration/bootstrap/reconciliation branch requires fresh read-only target-safety review and isolated reconciliation; never run its write path on shared Staging. |
| #45 | Open, Draft, mergeable | Stacked on #44. Extract and review read-only preflight deltas separately; do not merge wholesale. |

### Current phase gate

Phase 2 remains IN_PROGRESS. Do not advance to execution or operational-readiness claims until the outstanding repository reconciliation, migration safety review, capability-dispatch proof, persistent worker/queue evidence, and isolated end-to-end customer journey are complete. Green CI or file presence alone is insufficient.

### Safety boundary

No Neon DDL/DML/GRANT/migration, Cloudflare configuration, secrets, provider activation, production dispatch, or deployment was performed for this update. Historical branches and PRs have not been closed or deleted. Any future merge remains subject to explicit approval.
