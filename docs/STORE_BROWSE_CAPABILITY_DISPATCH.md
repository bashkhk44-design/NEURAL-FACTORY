# Store browse capability dispatch

This is the first capability-specific execution slice for the Universal Factory Orchestrator. It supports only `product.store.browse_products`; it does not mark the Store engine as fully implemented.

## Required approvals and runtime checks

1. The project must have a current approved specification.
2. The manager must create a draft capability profile for the project's Store product version.
3. The manager explicitly enables `browse_products@1` and approves the immutable profile.
4. The project must have approved construction points and an approved design.
5. The customer must approve the project estimate and separately authorize execution.
6. The manager starts the project pipeline. The orchestrator plan remains dry-run with `dispatchAllowed=false`; the pipeline calls the existing product-engine service only after the independent approval checks pass.
7. The runtime re-checks tenant/project ownership, current approved specification, active product version, selected capability in the immutable profile snapshot, snapshot digest, and optional bot binding before invoking the native project-scoped Store catalog.

## Scope limits

- The only orchestrator-dispatched capability in this slice is `product.store.browse_products`.
- The Store engine remains `contract_only`; unrelated Store actions still require full engine readiness and their own capability implementation and acceptance evidence.
- The orchestrator route does not start AI BUILDER for this capability, create a release, or deploy.
- The manager receives the read-only product listing for review. This slice does not add a new customer notification path.
- Customer Telegram conversations use the same action-specific readiness and canonical runtime service; the existing conversation outbox and notification workers remain responsible for their normal customer-bot flow.

## Database change

`20261211_store_browse_capability.sql` adds an optional read-only capability definition and maps it to Store product version 1. The migration is checksum-pinned in `migrations/runner.js`. It has not been run against Neon or any shared/production database.
