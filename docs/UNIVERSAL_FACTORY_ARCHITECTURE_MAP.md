# Universal Factory Orchestrator — Current Architecture Map

**Baseline:** main at fab78de6dd5b2aad13ea32f15938c942996f7de1 (2026-11-28).
**Purpose:** document existing execution paths before adding a thin, opt-in orchestration layer. This document does not activate any engine or provider.

## 1. Existing project-intake and custom-build path

Customer Telegram update → intake-bot.js / Telegram update handlers → ai-intake.js → ai-router.js (interactive analyst) → normalizeIntakeResult() and requiredIntakeGaps() → existing project/spec persistence and customer review/approval → project-pipeline.js.

Project pipeline stages: project-db.js durable jobs/attempts/project lock → gemini-analyst.js → ai-builder.js (requires approved spec and approved design artifact) → ai-tester.js → ai-fixer.js (bounded retry) → ai-deployer.js (preflight only) → project-release.js (release candidate) → separate customer and manager release approvals → deployment authorization/readiness.

The pipeline enforces a current completed design job, matching spec version, manager approval of design and construction points, a project-level lock, durable stage jobs, testing before release candidate creation, and no deployment during pipeline completion (deployed=false). Preserve these controls; the orchestrator must not call the builder or pipeline before existing approvals.

## 2. Existing custom-engine path (distinct entry, shared downstream pipeline)

Customer product-engine conversation → product-engine-conversation-controller.js → durable conversation repository and idempotent Telegram update/outbox → product-engine-telegram-runtime.js → product-engine-service.js → product-engine-runtime.js / privileged dispatcher → product-engine-workflows/custom.js.

Custom workflow handles submit/update requirements, submit specification, and owner approval. Approval transactionally creates an approved project spec and queues an ANALYST project_ai_job. The existing project pipeline must still perform design/build/test/release gates.

This custom-engine route is a requirements/approval bridge into the project AI queue, not a second independent builder. The custom engine is currently contract_only; its privileged approval bridge is not evidence that the engine is runtime-ready.

## 3. Product-engine capability path

Telegram product conversation or trusted internal dispatch → product-engine-conversation-controller.js (optional guided intake) → durable PostgreSQL conversation sessions/outbox → product-engine-telegram-runtime.js → product-engine-service.js.

The service composes native catalogs, product-engine-registry.js, product-engine-adapter-contracts.js, product-engine-readiness.js, product-engine-runtime.js, product-engine-workflow-handlers.js, product-engine-workflows/<capability>.js, and product-engine-records.js. Result notifications use their own repository, worker, and sender.

The canonical runtime rejects unknown engines, undeclared actions, unsafe payloads, unready engines, unapproved project capability profiles, and mismatched tenant/project/bot context. The orchestrator must use this service boundary rather than invoking workflow handlers directly.

## 4. Nine retained capability engines

Active registry keys: media, topups, store, restaurant, booking, services, support, payments, custom. Each has a definition in product-engines/, a workflow in product-engine-workflows/, and shared dispatch/records infrastructure.

The readiness predicate requires implementationStatus=implemented, acceptance evidence, no unresolved adapter dependencies, and a ready adapter manifest. A registry entry is not automatically executable. Games is intentionally absent from the active registry; retained compatibility files must remain disabled.

## 5. Approval, job, idempotency, and data boundaries

- General project approvals: project-approvals.js ties approvals to project, spec version, and design job; project-pipeline.js re-checks them before work.
- Custom specification approval: custom.js validates owner identity and specification digest and transactionally records approval plus an ANALYST job.
- Engine execution: product-engine-runtime.js validates approved specification/capability profile and tenant ownership; engine records and conversation outbox provide durable idempotency and recovery.
- Pipeline execution: project-pipeline.js uses durable stage jobs and a project lock.
- PostgreSQL repositories/migrations own project specs, AI jobs, approvals, capability profiles, engine records, conversation sessions/outbox, and result notifications. Production/shared Neon must not be used for development acceptance tests.

These are complementary controls, not interchangeable approval mechanisms. The orchestrator may prepare a plan, but it must not mint approvals, bypass readiness, or create duplicate project/job records.

## 6. Provider and admin boundary — current gap

Provider adapters are injected into createProductEngineService(); default native catalogs exist for several capabilities. Local simulation adapters require explicit opt-in. Optional Media provider discovery records quotes and customer consent, but consent does not create a provider binding.

product-engine-admin-view.js is a read-only engine readiness report, not a provider-management dashboard. The reviewed code does not establish a general persistent provider registry with owner CRUD, per-customer encrypted credentials, service capability declarations, enable/disable, availability scopes, or isolated integration tests.

Provider management is a separate later workstream. Do not collect API secrets in chat, add a real provider, or imply that encryption/credential CRUD already exists. Before implementation, define a dedicated tenant-scoped credential vault and owner-authorized control-plane API, with encryption-at-rest and no secret values in logs or customer-facing responses.

## 7. Minimal target architecture

Add a thin Universal Factory Orchestrator above existing systems:

1. Reuse AI Intake/Analyst output to normalize customer intent and missing requirements.
2. Build a plan from explicit capability candidates and current engine readiness evidence.
3. Mark unavailable capabilities as blocked; never call an unready engine.
4. Route requirements not covered by ready capabilities to the existing custom requirements/approval bridge and then the existing project pipeline/AI Builder.
5. Present a single customer-readable plan and persist/accept it only through existing project approval controls.
6. After approval, delegate through existing service/pipeline boundaries; retain existing tests, release approvals, deployment readiness, idempotency, and audit records.

The first implementation slice is deliberately dry-run only. The feature flag defaults off. No project, job, approval, provider binding, external API call, Telegram delivery, deployment, or database mutation is permitted by the planner. Later slices can add persisted plan records and approved dispatch after dedicated integration tests.

## 8. Explicit non-goals for this slice

- No engine deletion, duplication, readiness promotion, or Games reactivation.
- No replacement of AI Intake, custom workflow, project pipeline, product-engine service, or Telegram outbox.
- No provider registration, credentials, billing, binding, or external provider calls.
- No production/shared database migration, secrets change, live Telegram, or deployment.
