# AI Usage Accounting and Project Budget Guard

## Scope

The AI Router records project-scoped provider usage in the existing `ai_usage` table. Each recorded attempt includes provider, model, stage, input/output tokens, estimated USD cost, cost certainty, outcome, and a unique request ID. Requests without a valid project ID are not assigned to a project ledger.

Project budgets are opt-in. A row in `project_ai_budgets` with `enabled = TRUE` activates the guard for that project. The guard serializes reservations by locking the project's budget row, checks recorded spend plus active reservations, and reserves the maximum configured request cost before contacting a provider. It settles the reservation after a successful response.

## Pricing configuration

Set `AI_MODEL_PRICING_JSON` to a JSON object keyed by `provider:model`. Each value must contain non-negative `inputPerMillionUsd` and `outputPerMillionUsd` numbers. Use the provider's current published rates for the exact model identifier configured in the router; do not copy example or stale rates.

The default maximum output reservation is 12,000 tokens per request. It can be reduced with `AI_BUDGET_MAX_OUTPUT_TOKENS`. The router enforces the same output cap for the supported providers.

If a project budget is enabled but the exact provider/model rate is missing, the request is rejected before dispatch. If an attempt has unknown cost, further budgeted requests for that project are blocked until the usage is reconciled. This is intentional fail-closed behavior.

## Budget provisioning

This change adds the database contract and runtime guard, but does not add a customer-facing budget editor. An authorized factory operator must provision or update the project's `project_ai_budgets` row through the approved administrative process, using the matching `project_id` and `client_id`. Never expose budget mutation to an untrusted client.

## Migration and rollout

The additive migration is `20261209_project_ai_budget_guard.sql`. It is included in the reviewed migration manifest, but this PR does not execute it against any hosted database. Apply it only through the separately approved staging-first migration procedure.

The migration marks pre-existing usage rows as `legacy`; it does not fabricate token counts or costs. New requests are marked `actual`, `estimated`, or `unknown`. Unknown usage on a budget-enabled project blocks additional provider calls until reconciled.

## Safety boundaries

- No provider API keys or credentials are stored in the usage ledger.
- No project budget is inferred from a customer-facing quote.
- No provider request is sent when the preflight reservation rejects the request.
- Reservations expire after ten minutes to recover from process termination; normal provider timeouts are shorter.
- This guard covers project-scoped AI Router calls that supply `usageContext.projectId`. Non-project/global calls are outside per-project budget enforcement.
- This PR does not activate or configure any project budget, run a migration, deploy a worker, or change hosted data.
