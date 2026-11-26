# Product Engine Lifecycle Policy — Proposed Registry

**Purpose:** Convert the deep source audit into a type-aware lifecycle contract for the nine active product engines.
**Baseline:** `main` at `6c814ce0add5f641f0705e89a1f2efa656ed7e26`; audit branch `fix/central-product-engine-lifecycle`.
**Status:** Proposed policy for review and implementation planning. This document is not yet runtime enforcement and does not authorize a database migration, deployment, or merge.

## 1. Governing rules

1. A lifecycle identity is the exact pair `(product_key, record_type)`; a record type alone is not sufficient.
2. Initial states are a separate allowlist. A state being reachable later does not make it a valid creation state.
3. Every transition is a directed edge. The caller's `fromStatuses` is a concurrency precondition, not permission to invent an edge.
4. Provider statuses are external vocabulary. They must be normalized to an internal status before calling the record repository.
5. Reconciliation is source-state-specific. A provider response accepted by one reconciliation operation must not be accepted from every other reconciliation state.
6. Terminal states are closed by default. Reopening requires an explicit named edge and business rule.
7. Self-transitions are prohibited by default. Explicit idempotent no-op/result-refresh edges are registered only where current provider workflows require them: top-up pending/refund-pending, service accepted/in-progress, payment pending, and custom requirement editing. Support ticket self-transitions remain prohibited.
8. `transitionMany` must validate every individual edge and any cross-record invariant before applying the transaction.
9. Unknown product/type pairs, unknown statuses, and undeclared edges fail closed.
10. This registry applies only to `product_engine_records`; it does not govern project jobs, conversation sessions/outboxes, catalog rows, inventory reservations, native booking slots, or games tables.

## 2. Registry — initial states and observed edges

The edges below reflect current workflow behavior. Where a source path is unsafe or ambiguous, the edge is marked **HOLD** and must not be enabled until the decision in section 4 is resolved.

### 2.1 `media / media_access`

- Initial: `resolving`.
- Allowed: `resolving -> authorized`; `resolving -> authorization_failed`.
- Terminal: `authorized`, `authorization_failed`.
- Reopen: no.
- Notes: access expiry is evaluated from the authorization result; expiry does not imply that this record should be reopened. A fresh access attempt should create a new record/idempotency identity.

### 2.2 `topups / topup_order`

- Initial: `quoting`.
- Quote: `quoting -> quoted`; `quoting -> quote_reconciliation_required`; `quote_reconciliation_required -> quoted | failed`; `quoting -> failed` is allowed only after quote reconciliation establishes `failed` or `not_found`.
- Submit: `quoted -> submitting`; `submitting -> provider_pending | fulfilled | failed | reconciliation_required`; `provider_pending -> provider_pending | fulfilled | failed`; `reconciliation_required -> provider_pending | fulfilled | failed`.
- Refund: `fulfilled -> refund_requested`; `refund_requested -> refund_pending | refunded | refund_rejected | refund_reconciliation_required`; `refund_pending -> refund_pending | refunded | refund_rejected`; `refund_reconciliation_required -> refund_pending | refunded | refund_rejected`.
- Terminal: `failed`, `refunded`, `refund_rejected`. `fulfilled` is terminal for fulfillment but may enter the separate refund sub-lifecycle.
- Reopen: no general reopening.
- Note: a no-change provider `pending` response should return the existing record without writing a self-transition; if the implementation persists repeated pending checks, that self-edge must be explicitly approved.

### 2.3 `store / store_order`

- Initial: `quoting`.
- Quote: `quoting -> quoted | quote_reconciliation_required`; `quote_reconciliation_required -> quoted | failed`; `quoting -> failed` only after a definitive quote failure/not-found result.
- Stock reservation: `quoted -> reserving_stock`; `reserving_stock -> awaiting_payment | failed | stock_reconciliation_required`; `stock_reconciliation_required -> awaiting_payment | failed`.
- Payment handoff: `awaiting_payment -> payment_pending`.
- Payment settlement: `payment_pending -> paid | payment_failed`.
- Cancellation: `awaiting_payment -> cancellation_requested`; `payment_failed -> cancellation_requested`; `cancellation_requested -> cancelled | cancellation_reconciliation_required`; `cancellation_reconciliation_required -> cancelled`.
- Terminal: `failed`, `paid`, `cancelled`. `payment_failed` is not terminal because the current workflow permits stock release/cancellation.
- Reopen: no. A cancelled or paid order cannot return to checkout.
- Note: a reservation reconciliation response of `not_found` triggers a retry of stock reservation; it is not itself a lifecycle destination. Cancellation reconciliation `not_found` currently means “no release confirmed yet” and leaves the record unchanged.

### 2.4 `restaurant / restaurant_order`

- Initial: `quoting`.
- Quote: `quoting -> quoted | quote_reconciliation_required`; `quote_reconciliation_required -> quoted | failed`.
- Submit: `quoted -> submitting`; `submitting -> accepted | rejected | status_reconciliation_required`.
- Order progression: `accepted -> preparing -> ready -> completed` is the expected monotonic progression when those provider states are exposed; direct skips may be needed for providers that only report the latest state and must be explicitly allowed as forward-only edges.
- Cancellation: `quoted | accepted -> cancelling`; `cancelling -> cancelled | cancellation_rejected | cancellation_reconciliation_required`.
- **HOLD:** current `track_order` accepts one broad provider status list from `submitting`, `status_reconciliation_required`, and `cancellation_reconciliation_required`, then writes the returned provider status directly. Do not encode that broad behavior as an unrestricted transition set.
- **HOLD:** determine which order progression states can be reached directly from submit/reconciliation and what should happen if cancellation reconciliation reports `accepted`, `preparing`, or `ready`.
- Candidate terminal states: `completed`, `rejected`, `cancelled`, `cancellation_rejected`, `failed`. Confirm whether `cancellation_rejected` returns the order to a live state or is terminal.

### 2.5 `booking / booking_reservation`

- Initial: `reserving`.
- Reserve: `reserving -> held | slot_unavailable | reservation_reconciliation_required`.
- Confirm: `held -> confirming`; `confirming -> confirmed | rejected | confirmation_reconciliation_required`.
- Cancel: `held | confirmed -> cancelling`; `cancelling -> cancelled | cancellation_rejected | cancellation_reconciliation_required`.
- **HOLD:** current reconciliation accepts all of `held`, `confirmed`, `cancelled`, `expired`, `slot_unavailable` from all six reserve/confirm/cancel source states. This must be split into three source-specific maps:
  - reserve reconciliation: `held`, `slot_unavailable`, `expired`;
  - confirmation reconciliation: `confirmed`, `rejected` (and possibly `held` if provider explicitly confirms that confirmation did not occur);
  - cancellation reconciliation: `cancelled`, `cancellation_rejected` or a documented return to `held/confirmed`.
- Candidate terminal states: `slot_unavailable`, `expired`, `rejected`, `cancelled`, subject to the confirmation/cancellation decisions above.
- Do not allow a cancellation reconciliation result to jump directly to `slot_unavailable`, or a reserve reconciliation result to jump to `confirmed`, without a business rule.

### 2.6 `services / service_request`

- Initial: `requested`.
- Quote: `requested -> quoting`; `quoting -> quoted | quote_reconciliation_required`.
- Submit: `quoted -> submitting`; `submitting -> accepted | rejected | execution_reconciliation_required`.
- Execution: `accepted -> in_progress | delivered | rejected`; `in_progress -> delivered | rejected`; provider `completed` is normalized to internal `delivered`.
- Acceptance: `delivered -> completed`.
- **HOLD:** `delivery_reconciliation_required` is accepted as a source by tracking but no producer was found in the inspected workflow. Do not register it as reachable until a producer is found or the state is deliberately deprecated.
- Candidate terminal: `rejected`, `completed`. Whether a provider `rejected` after `accepted/in_progress` is final must be confirmed.

### 2.7 `support / support_ticket`

- Initial: `open`.
- Initial-message failure recovery: `open -> message_write_failed -> open`.
- Active statuses currently accepted by workflow: `open`, `waiting_for_staff`, `answered`, `escalated`.
- Customer reply: any active status -> `open`.
- Staff reply: any active status -> `answered`.
- Escalation: any active status -> `escalated`.
- Customer close: any active status -> `closed`.
- **HOLD:** `waiting_for_staff` is accepted as active but no transition that produces it was found. Identify its producer or remove it from the active set.
- Terminal: `closed`. `message_write_failed` is recoverable, not terminal.
- Self-transition: reply while already `open`, staff reply while already `answered`, or escalation while already `escalated` can produce same-status writes through the current broad active set. Prefer a no-op result update or explicitly approve only those self-edges; do not allow arbitrary self-transition.

### 2.8 `payments / payment`

- Initial: `creating`.
- Store-linked creation: `creating -> provider_request_pending` as part of the atomic pair with `store_order: awaiting_payment -> payment_pending`.
- Provider creation: `creating | provider_request_pending -> pending`; creation uncertainty: `creating | provider_request_pending -> creation_reconciliation_required`; definitive local failure: `creating -> failed`.
- Reconciliation: `creating | provider_request_pending | creation_reconciliation_required | pending | reconciliation_required -> pending | succeeded | failed`, with `not_found` meaning no transition. This broad source/result combination must be narrowed by source where provider semantics require it.
- Webhook settlement: `pending | provider_request_pending | reconciliation_required -> succeeded | failed`.
- Terminal: `succeeded`, `failed`.
- **HOLD:** `creation_reconciliation_required` and `reconciliation_required` are distinct strings and must remain distinct until their producers and intended webhook/reconciliation semantics are documented. Do not merge them.
- **HOLD:** when a payment is linked to a store order, settlement must atomically pair `payment -> succeeded/failed` with `store_order: payment_pending -> paid/payment_failed`, unless the pair is already consistently settled.

### 2.9 `payments / payment_event`

- Initial: `received`.
- Allowed: `received -> applied`.
- Terminal: `applied`.
- Duplicate verified events may return the already-applied event without another transition.
- No other event status is currently produced by the workflow.

### 2.10 `custom / custom_project_request`

- Initial: `collecting_requirements`.
- Requirement edit: explicit self-transition `collecting_requirements -> collecting_requirements`, guarded by optimistic concurrency.
- Submission: `collecting_requirements -> spec_submitted`.
- Owner approval: `spec_submitted -> spec_approved`.
- Terminal in the current flow: `spec_approved`. No reject/cancel/reopen transition is exposed.
- Approval is coordinated with `client_projects.status`, approved `project_specs`, and ANALYST job creation in one PostgreSQL transaction. The record lifecycle policy must not replace or weaken those project-level invariants.

## 3. Atomic cross-record invariants

### 3.1 Store payment creation

One transaction must contain exactly the semantic pair:
- `payments/payment: creating -> provider_request_pending`
- `store/store_order: awaiting_payment -> payment_pending`

The pair is valid only when the payment payload references the same store order and the amount/currency match the reserved quote. The existing workflow performs these validations before calling `transitionMany`; the central layer should enforce the lifecycle edge and record type, while the payments workflow retains amount/currency/reference validation.

### 3.2 Store payment settlement

For a linked payment:
- `payment: pending | provider_request_pending | creation_reconciliation_required | reconciliation_required -> succeeded` pairs with `store_order: payment_pending -> paid`.
- `payment: pending | provider_request_pending | creation_reconciliation_required | reconciliation_required -> failed` pairs with `store_order: payment_pending -> payment_failed`.

A mismatched outcome (payment succeeded + order payment_failed, or payment failed + order paid) must be rejected. If one side is already at the matching target, only the remaining transition plus event application may proceed, after verifying the pair.

### 3.3 Payment webhook event

The `payment_event` edge `received -> applied` must be in the same transaction as any settlement transitions caused by that event. Duplicate already-applied events are idempotent reads, not new lifecycle transitions.

## 4. Resolved conservative decisions (owner instruction: execute next step)

The following decisions resolve D1–D12 using fail-closed behavior. They are engineering defaults for the first enforcement rollout, not claims that every provider supports every edge. Unknown legacy rows remain readable but cannot be newly created or transitioned until explicitly registered.

| ID | Adopted decision |
|---|---|
| D1 | Restaurant progression is monotonic. Forward skips are allowed from `accepted` to `ready/completed` and from `preparing` to `completed`; backward transitions are forbidden. |
| D2 | Cancellation reconciliation may resolve to `cancelled`, `cancellation_rejected`, or a provider-confirmed live progression state (`accepted/preparing/ready/completed`) through explicit edges only. |
| D3 | `cancellation_rejected` is terminal in the first release because the current workflow exposes no safe restoration/retry operation. |
| D4 | Booking reconciliation is operation-specific: reserve can resolve to `held/slot_unavailable/expired`; confirm can resolve to `confirmed/rejected` (or `held` only as an explicit “confirmation did not occur” result); cancel can resolve to `cancelled`, `held`, or `confirmed`; `held/confirmed` mean the provider explicitly reports that cancellation did not occur and restore the known live state. Cross-operation outcomes are rejected. |
| D5 | `delivery_reconciliation_required` is treated as legacy/unreachable; it is readable but no new transition into or out of it is registered. |
| D6 | `waiting_for_staff` is treated as legacy/unreachable; it is readable but cannot be created or used as a new transition target/source. |
| D7 | Support status self-transitions are prohibited. Repeated messages may update message records, but do not write a same-status ticket transition. |
| D8 | `creation_reconciliation_required` remains a creation uncertainty state; `reconciliation_required` remains a later payment settlement uncertainty state. Both can resolve to `pending/succeeded/failed` only through payment reconciliation; verified settlement webhooks may settle only `pending/provider_request_pending/reconciliation_required`. |
| D9 | Payment `failed` is terminal. A retry requires a new payment record and idempotency key. |
| D10 | Store `payment_failed` can only proceed to `cancellation_requested` in this release; no retry edge is introduced. |
| D11 | Top-up `fulfilled` can only enter the refund sub-lifecycle through `refund_requested`; it cannot return to submission or fulfillment. |
| D12 | No database-wide legacy inventory is claimed. Before enabling repository enforcement in a deployed environment, run a read-only staging inventory grouped by product key, record type, and status. Existing unknown rows remain readable; unknown writes fail closed. |

## 5. Implementation contract

These are not cosmetic. The policy registry should not be marked final until each is answered by code evidence or an explicit product decision.

| ID | Question | Safe default |
|---|---|---|
| D1 | Does restaurant `preparing/ready/completed` permit forward skips from `accepted` or `status_reconciliation_required`? | Permit only monotonic forward progression; disallow backward edges. |
| D2 | What should restaurant cancellation reconciliation do when provider reports `accepted/preparing/ready`? | Return to the provider-confirmed live state only through explicit cancellation-rejected recovery edges; never write it indiscriminately. |
| D3 | Should `cancellation_rejected` be terminal for restaurant and booking? | Treat as non-terminal only if workflow explicitly restores the active reservation/order state. |
| D4 | Split booking reconciliation by operation (reserve, confirm, cancel)? | Yes; reject cross-operation outcomes. |
| D5 | Is service `delivery_reconciliation_required` still produced? | Treat as unreachable and reject until a producer is located. |
| D6 | Who produces support `waiting_for_staff`? | Reject creation/transition into it until a producer is identified; keep legacy rows readable. |
| D7 | Should support same-status writes be allowed for reply/escalation? | No status self-edge except explicitly registered no-op/update use cases. |
| D8 | What is the lifecycle purpose of payment `reconciliation_required` versus `creation_reconciliation_required`? | Keep separate; allow webhook settlement only for the exact documented producer states. |
| D9 | Is payment `failed` always terminal? | Yes unless a distinct retry/new-payment record workflow is implemented. |
| D10 | Can store `payment_failed` be retried, or only cancelled? | Current workflow only supports cancellation; do not add retry edges. |
| D11 | Is top-up `fulfilled` final except for refund sub-lifecycle? | Yes; only `fulfilled -> refund_requested` is allowed. |
| D12 | Are any old persisted record types/statuses outside the nine current workflows? | Inventory DB rows read-only before enabling enforcement; preserve legacy readability and block unknown writes. |

## 5. Implementation contract

### 5.1 Pure policy module

Create a pure module (proposed path: `product-engine-lifecycle-policy.js`) exporting immutable registry data and validators:
- `getLifecycle(productKey, recordType)`
- `assertInitialStatus(productKey, recordType, status)`
- `assertTransition(productKey, recordType, fromStatus, toStatus)`
- `assertTransitionBatch(transitions)` for per-edge checks and registered cross-record invariants.

No database access, environment reads, clock, network, or side effects belong in this module.

### 5.2 Repository integration

- `create` calls `assertInitialStatus` before SQL.
- `transition` obtains the current row's `record_type` and validates its exact current -> target edge inside the transaction/conditional update boundary; caller-supplied `fromStatuses` must not be treated as the authoritative current type or edge.
- `transitionMany` loads/locks the target rows within one transaction, verifies product key, record type, tenant/project, current status, and each edge; validates registered cross-record pair rules; then performs updates and audit writes atomically.
- Preserve caller-provided `transactionClient` semantics used by custom approval.
- Do not change read/list behavior for legacy records in the first enforcement patch.
- Avoid schema migration in the first pass unless code evidence shows a writer bypassing the repository.

### 5.3 Compatibility and rollout

1. Add policy tests first, including every allowed edge and representative forbidden edges.
2. Add tests proving a caller cannot authorize an invalid edge by supplying a broad `fromStatuses`.
3. Add atomic batch tests for correct and mismatched payment/store pairs.
4. Add legacy-row compatibility fixtures and, separately, a read-only staging data inventory before enabling enforcement.
5. Run focused tests, full `npm test`, `node --check` on touched JavaScript, and `git diff --check`.
6. Only after all checks pass should a PR be proposed. Do not merge or deploy without explicit approval.

## 6. Scope exclusions

The following are separate lifecycle domains and must remain separate policy modules:
- `client_projects`, `project_specs`, `project_ai_jobs`, `project_ai_job_attempts`, release candidates, deployment authorizations;
- native `booking_reservations` and store inventory reservations;
- manual payment intents and top-up fulfillment catalog state;
- media rights/catalog state and service catalog state;
- conversation sessions, conversation outbox, and result-notification outbox;
- platform queue, Telegram update leases, bot runtime/heartbeat state;
- deprecated `product_games` records.

## 7. Current approval status

- The source inventory is documented in `docs/PRODUCT_ENGINE_LIFECYCLE_AUDIT.md`.
- The conservative D1–D12 decisions above are adopted for the first implementation pass. The registry also explicitly permits only the observed provider-refresh and custom-edit self-edges listed in rule 7; support self-edges remain blocked. The registry remains subject to provider-specific validation and staging data inventory.
- No code, migration, database row, secret, provider setting, deployment, or `main` branch is changed by this document.
