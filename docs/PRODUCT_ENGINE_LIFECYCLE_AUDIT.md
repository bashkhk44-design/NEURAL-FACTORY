# Product Engine Lifecycle Audit

**Scope:** source audit of the nine active product-engine workflows and the shared record repository on `main`, captured on `fix/central-product-engine-lifecycle`.
**Audit baseline:** `6c814ce0add5f641f0705e89a1f2efa656ed7e26`.
**Status:** inventory and findings only. This document does not authorize a runtime policy change, migration, deployment, or merge.

## 1. Executive findings

1. The shared repository validates status syntax and compares the current row against caller-supplied `fromStatuses`; it does not validate a transition against a `record_type`-specific transition graph.
2. `create` accepts any syntactically valid status for an active product key and record type. Initial-state ownership is therefore left to callers.
3. `transitionMany` is transactionally atomic and audits each update, but it does not validate the record type's lifecycle or the semantic relationship between linked records.
4. The only direct SQL writes to `product_engine_records` found in the scanned production JavaScript are in `product-engine-records.js`. Custom approval locks the row directly inside its transaction, then delegates the status change to `records.transition(..., transactionClient: client)`; it does not issue its own status UPDATE.
5. Custom approval does directly update `client_projects.status` from `collecting_requirements` to `spec_approved`. This is a separate project lifecycle, coordinated atomically with the custom-request transition and project-spec / AI-job creation.
6. Conversation sessions, conversation outbox, result-notification outbox, legacy bot runtime, and the deprecated games runtime have separate status domains. They must not be folded into the nine product-record lifecycle graph.

## 2. Active record types and observed lifecycle

The transitions below describe paths visible in current workflow code. They are an observed implementation inventory, not an approved product policy. Reconciliation statuses are retained as distinct states.

### 2.1 Media — `media_access`

- Initial: `resolving`.
- Success: `resolving -> authorized`.
- Failure: `resolving -> authorization_failed`.
- Replay revalidates the authorization source and access expiry; authorization is not treated as a permanent entitlement.
- No other transition is exposed by this workflow.

### 2.2 Top-ups — `topup_order`

- Initial: `quoting`.
- Quote result: `quoting -> quoted`; uncertain quote call: `quoting -> quote_reconciliation_required`.
- Quote reconciliation accepts provider results `pending`, `quoted`, `failed`, `not_found`. Pending remains unchanged; quoted resolves to `quoted`; failed/not-found resolve to internal `failed`.
- Customer confirmation: `quoted -> submitting`.
- Submission provider results: `pending`, `fulfilled`, `failed`; provider `pending` maps to `provider_pending`. Transport/uncertain failure maps to `reconciliation_required`.
- Order reconciliation is available from `submitting`, `provider_pending`, `reconciliation_required`; provider results `pending`, `fulfilled`, `failed` map to `provider_pending`, `fulfilled`, `failed`.
- Refund: `fulfilled -> refund_requested`; provider results `pending`, `refunded`, `rejected` map to `refund_pending`, `refunded`, `refund_rejected`; uncertain failure maps to `refund_reconciliation_required`.
- Refund reconciliation is accepted from `refund_requested`, `refund_pending`, `refund_reconciliation_required` and maps the same three provider outcomes to `refund_pending`, `refunded`, `refund_rejected`.
- The current workflow does not define an explicit retry/reopen path from `failed`, `refunded`, or `refund_rejected`.

### 2.3 Store — `store_order`

- Initial: `quoting`.
- Quote: `quoting -> quoted`; uncertainty: `quoting -> quote_reconciliation_required`.
- Quote reconciliation accepts `pending`, `quoted`, `failed`, `not_found`; pending remains unchanged, quoted resolves to `quoted`, failed/not-found resolve to `failed`.
- Confirmation: `quoted -> reserving_stock`.
- Stock reservation accepts `reserved`, `out_of_stock`; maps to `awaiting_payment`, `failed`. Uncertain reservation maps to `stock_reconciliation_required`.
- Stock reconciliation starts from `reserving_stock` or `stock_reconciliation_required`; accepts `pending`, `not_found`, `reserved`, `out_of_stock`. It may retry reservation after `not_found`; final outcomes map to `awaiting_payment` or `failed`.
- Payment handoff: `awaiting_payment -> payment_pending`, atomically paired with payment creation.
- Payment outcomes: `payment_pending -> paid` or `payment_failed`, atomically paired with the payment record transition.
- Cancellation can start from `awaiting_payment` or `payment_failed`: `-> cancellation_requested`. Stock-release outcomes `released` and `pending` map to `cancelled` and `cancellation_reconciliation_required`.
- Cancellation reconciliation accepts `pending`, `not_found`, `reserved`, `released`; it may retry release when still reserved, then resolve to `cancelled` or remain in reconciliation.
- Store workflow does not expose cancellation from `paid`.

### 2.4 Restaurant — `restaurant_order`

- Initial: `quoting`.
- Quote: `quoting -> quoted`; uncertainty: `quoting -> quote_reconciliation_required`.
- Quote reconciliation accepts `pending`, `not_found`, `quoted`, `expired`; pending remains unchanged, not-found triggers a quote retry, quoted resolves to `quoted`, expired resolves to `failed`.
- Submit: `quoted -> submitting`; provider `accepted` / `rejected` map directly; provider `pending` or uncertain failure maps to `status_reconciliation_required`.
- Order reconciliation accepts `accepted`, `preparing`, `ready`, `completed`, `rejected`, `cancelled`, `cancellation_rejected`, `not_found`, `pending`. Pending/not-found leave the record unchanged; other values are written as internal statuses.
- Cancellation can start from `quoted` or `accepted`: `-> cancelling`; provider `cancelled` / `rejected` / `pending` map to `cancelled` / `cancellation_rejected` / `cancellation_reconciliation_required`.
- Note: reconciliation currently writes several provider statuses directly as internal statuses. The policy must explicitly approve this mapping rather than assume provider and internal status vocabularies are identical.

### 2.5 Booking — `booking_reservation`

- Initial: `reserving`.
- Reserve response `held`, `unavailable`, `pending` maps to `held`, `slot_unavailable`, `reservation_reconciliation_required`.
- Confirm: `held -> confirming`; provider `confirmed`, `rejected`, `pending` maps to `confirmed`, `rejected`, `confirmation_reconciliation_required`.
- Cancel: `held` or `confirmed -> cancelling`; provider `cancelled`, `rejected`, `pending` maps to `cancelled`, `cancellation_rejected`, `cancellation_reconciliation_required`.
- Reservation reconciliation is callable from `reserving`, `reservation_reconciliation_required`, `confirming`, `confirmation_reconciliation_required`, `cancelling`, `cancellation_reconciliation_required`. It accepts `held`, `confirmed`, `cancelled`, `expired`, `slot_unavailable`, `not_found`, `pending`; pending/not-found leave the record unchanged.
- Important review item: a single reconciliation action can resolve reservation, confirmation, or cancellation states. The allowed source-state-to-result matrix must be narrower than the provider response allowlist to prevent impossible jumps.

### 2.6 Services — `service_request`

- Initial: `requested`.
- Quote: `requested -> quoting -> quoted`; uncertainty: `quoting -> quote_reconciliation_required`.
- Confirm quote: `quoted -> submitting`; provider `accepted`, `rejected`, `pending` maps to `accepted`, `rejected`, `execution_reconciliation_required`.
- Track is available from `submitting`, `execution_reconciliation_required`, `accepted`, `in_progress`, `delivery_reconciliation_required`.
- Tracking accepts `accepted`, `in_progress`, `delivered`, `completed`, `rejected`, `pending`, `not_found`; pending/not-found leave the record unchanged; provider `completed` is normalized to `delivered`.
- Customer acceptance: `delivered -> completed`.
- Review item: `delivery_reconciliation_required` is an allowed track source, but the inspected flow does not show a transition into that state. Confirm whether it is legacy, unreachable, or produced by another writer before finalizing the graph.

### 2.7 Support — `support_ticket` and `support_message`

- Ticket initial: `open`; initial-message persistence failure: `open -> message_write_failed`; recovery: `message_write_failed -> open`.
- The active/open set is `open`, `waiting_for_staff`, `answered`, `escalated`.
- Customer reply moves any active/open status to `open`.
- Staff reply moves any active/open status to `answered`.
- Escalation moves any active/open status to `escalated`.
- Customer close moves any active/open status to `closed`.
- The workflow accepts `waiting_for_staff` as an active status but the inspected actions do not set it. Its producer/meaning needs confirmation.
- Message initial: `recorded`; no later message transition is exposed.
- This is a set-based lifecycle, not a simple linear state machine. The final policy must explicitly encode the permitted edges.

### 2.8 Payments — `payment` and `payment_event`

- Payment initial: `creating`.
- Linked store-payment creation uses atomic pair: payment `creating -> provider_request_pending`; store order `awaiting_payment -> payment_pending`.
- Provider creation accepts `pending` and `requires_action`; internal payment status becomes `pending`, while the exact provider result is retained in result metadata.
- Creation uncertainty can move to `creation_reconciliation_required`; creation recovery may use `creating`, `provider_request_pending`, `creation_reconciliation_required`, `pending`, or `reconciliation_required`.
- Payment reconciliation accepts provider `pending`, `succeeded`, `failed`, `not_found`; not-found leaves state unchanged. For linked store orders, succeeded/failed is paired atomically with `payment_pending -> paid/payment_failed`.
- Webhooks accept only verified `payment.succeeded` and `payment.failed`; payment may transition from `pending`, `provider_request_pending`, or `reconciliation_required` to `succeeded` or `failed`. A linked store order transitions from `payment_pending` to `paid` or `payment_failed`.
- Payment event initial: `received`; successful application: `received -> applied`.
- Review item: the reconciliation entry condition includes `creation_reconciliation_required`, but the webhook eligibility check also includes `reconciliation_required`; keep these distinct until their exact producers and recovery semantics are confirmed.

### 2.9 Custom project request — `custom_project_request`

- Initial: `collecting_requirements`.
- Requirement edits are a self-transition: `collecting_requirements -> collecting_requirements`, protected by `expectedUpdatedAt`.
- Submission: `collecting_requirements -> spec_submitted`.
- Owner approval: `spec_submitted -> spec_approved`.
- Approval is a multi-write PostgreSQL transaction: lock project and request, insert approved project spec, update `client_projects.status` from `collecting_requirements` to `spec_approved`, create/recover ANALYST job, then transition the product record through the shared repository using the same transaction client.
- The direct `UPDATE` is to `client_projects`, not to `product_engine_records`.
- No re-open, reject, or cancel path is exposed in the inspected workflow.

## 3. Direct-write audit

### 3.1 Product record table

The recursive Git tree contained 369 files (not truncated). All 120 tracked production JavaScript files (excluding tests) and all 34 tracked SQL migration files were scanned for direct SQL mutations of `product_engine_records`. The matching mutation statements were confined to:

- `product-engine-records.js`: the shared `INSERT`, single-record `UPDATE`, and batch `UPDATE` paths.
- `product-engine-workflows/custom.js`: direct `SELECT ... FOR UPDATE` to lock/read the request within approval, followed by `records.transition(..., transactionClient: client)`; no direct status UPDATE.

The table migration `migrations/20261123_product_engine_records.sql` constrains status to a syntactic regular expression, not a per-type state set. This is consistent with the missing central lifecycle enforcement.

This scan is scoped to tracked JavaScript and SQL migration files on the audited tree. It is not a proof about dynamically generated SQL, external services, manual database access, or files outside the tracked tree. No database trigger or migration-side status mutation for `product_engine_records` was found.

### 3.2 Separate status domains (not product-record transitions)

- `client_projects.status`: custom approval updates this separately and atomically with the custom request.
- `project_specs.status`, `project_ai_jobs.status`, and release/deployment authorization statuses: project build/deployment lifecycle.
- Conversation session and conversation outbox statuses in `product-engine-conversation-repository.js`.
- Result-notification outbox statuses in `product-engine-result-notification-repository.js`.
- Legacy bot worker / job / heartbeat statuses in runtime worker files, plus project AI job/attempt, project spec, release candidate, and deployment authorization lifecycles.
- Deprecated games runtime writes `product_games.status`; games are not one of the nine active product-record engines and are not to be added to this policy.

## 4. Central enforcement requirements

The implementation should be type-aware and fail closed.

### 4.1 Record-type registry

Define a single authoritative registry keyed by the pair `productKey + recordType`. Each entry must specify:

- allowed initial status (or a small explicit initial set if genuinely required);
- all internal statuses;
- permitted directed transitions;
- terminal statuses and whether any terminal state can be reopened;
- reconciliation source states and permitted reconciliation destinations;
- whether self-transitions are permitted and for what purpose;
- linked-record invariants, where applicable.

Unknown product/type pairs must be rejected. An active product key alone is insufficient to establish a valid record type.

### 4.2 Repository enforcement

- `create`: reject initial statuses not declared for that exact product/type pair.
- `transition`: validate every requested edge against the registry before issuing SQL, then retain current tenant, project, source-state, optimistic concurrency, transaction, and audit checks.
- `transitionMany`: validate every edge and each record identity before opening the transaction. Add explicit cross-record invariants for payment/store pairs; atomicity alone is not a semantic guarantee.
- Keep the custom approval `transactionClient` behavior intact.
- Do not infer validity from caller-provided `fromStatuses`; those values are concurrency guards, not authorization to invent an edge.

### 4.3 Provider boundary

Provider statuses must be normalized to internal statuses at adapter/workflow boundaries. A provider response allowlist is not itself an internal transition allowlist. In particular, restaurant and booking reconciliation currently accept broad provider result sets while the source state may be a cancellation or confirmation reconciliation state.

### 4.4 Compatibility and rollout

- Inventory existing database rows by `product_key, record_type, status` before enabling enforcement.
- Compare observed rows against the registry; do not silently coerce or rewrite records.
- Decide explicit treatment for legacy/unknown statuses before enforcement.
- No schema migration is required for the first application-layer enforcement if all writes pass through the shared repository; a DB trigger/constraint is a separate hardening decision and must not be introduced without evidence of bypass writers and a migration plan.

## 5. Required tests before merging

1. Every registered record type accepts only its declared initial status.
2. Every declared edge succeeds for the correct product/type.
3. Every undeclared edge fails, including cross-engine status names and terminal-state reopening.
4. A valid source status supplied by the caller cannot authorize an invalid destination.
5. `transitionMany` rejects invalid individual edges before SQL and rejects invalid payment/store pair combinations.
6. `transitionMany` remains atomic and rolls back all rows and audit events on failure.
7. Custom approval continues to use the caller's transaction client and commits project status, spec, ANALYST job, request transition, and audit event together.
8. Reconciliation tests cover each source state against every accepted provider result, including impossible combinations.
9. Existing data compatibility tests cover all currently persisted status values.
10. No test may connect to production Neon; use isolated fixtures or explicit staging-only safeguards.

## 6. Open decisions before coding

- Confirm whether `service_request.delivery_reconciliation_required` is still produced anywhere.
- Confirm the intended meaning/producer of support `waiting_for_staff`.
- Decide whether restaurant provider statuses `preparing` and `ready` are internal canonical states and which source states may reach them.
- Restrict booking reconciliation outputs by source state (reserve vs confirm vs cancel).
- Clarify the distinction between payment `creation_reconciliation_required` and `reconciliation_required`.
- Decide whether store cancellation reconciliation may be entered from `payment_failed` only, and confirm all failure paths.
- Decide whether a terminal state may ever be reopened; current workflows do not expose general reopening.
- Confirm whether a record-type registry should live in a dedicated module or alongside `product-engine-records.js`; prefer a dedicated pure module to keep persistence and lifecycle policy separately testable.

## 7. Non-actions

No application code, SQL migration, database, secret, provider configuration, deployment, `main` branch, or pull request was changed by this audit. The document is a review artifact on the isolated work branch only.
