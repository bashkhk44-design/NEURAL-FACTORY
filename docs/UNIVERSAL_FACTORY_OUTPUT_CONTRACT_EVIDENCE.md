# Universal Factory Output-Contract Evidence

## Scope and rule

This document records the return shapes observed in the workflow implementation at base commit `8421328b7919a17024cc3a0a2edffc597b10b864` (PR #97). It is an evidence inventory, not a claim that runtime output validation has already been implemented.

The customer action inventory is 45 actions across the nine legacy capability domains. The Universal Factory Orchestrator consumes the capability layer; these domains remain reusable capability implementations, not independent customer-facing orchestrators.

A return shape is marked **adapter-dependent** when the workflow returns a value directly from an injected adapter without validating or normalizing its structure. Such a shape must not be turned into a guessed public output schema. Errors/throws are not success outputs.

## Shared persisted-record shape

The shared repository in `product-engine-records.js` returns persisted record objects containing the record identity and tenant scope, `product_key`, `record_type`, `status`, `idempotency_key`, `payload`, `result`, and timestamps. The exact selected columns vary by repository method; do not require `bot_id` or a timestamp field unless the particular query guarantees it.

The workflow's returned record is an internal service result. A separate customer-safe projection must whitelist fields and redact secrets or provider-only data. In particular, `media.request_access` stores an authorized `accessUrl` inside `record.result`; this must never be exposed by a generic record serializer or logs.

## Shared records repository method projections

The workflow-level record envelopes depend on which repository method is called:

| Repository method | Observed return |
|---|---|
| `create` | `{created:boolean,record:Record}`; on an idempotency collision, the existing record is returned with `created:false`. |
| `findByIdempotencyKey` | `Record|null`. |
| `get` | `Record|null`; its SQL explicitly casts `updated_at` to text. |
| `list` | `Record[]`; bounded to 1–50 rows. |
| `transition` | Updated `Record`; SQL returns the row after status/result transition. |
| `transitionMany` | Updated `Record[]`; atomically transitions 2–10 records. |

The repository SELECTs include identity, tenant/project scope, product and record type, status, idempotency key, payload/result, and timestamps. They also select `bot_id`; however, it is an internal isolation field and should not be part of a customer-facing record projection. Timestamp representation is not uniform: `get` casts `updated_at` to text, while the other methods return PostgreSQL timestamp values through the driver. Do not define one strict serialized timestamp type until the projection boundary normalizes it.

## Validated nested quote projections

These are the normalized quote objects written into persisted `record.result.quote`; they are not standalone workflow return values.

| Workflow | Normalized quote projection | Validation evidence |
|---|---|---|
| Store | `{items:[{productId,title,quantity,unitAmountMinor,lineAmountMinor}],amountMinor,currency,expiresAt}` | `validateQuote` verifies requested item identity/quantity, safe-integer line arithmetic and total equality; expiration is normalized to ISO-8601. |
| Restaurant | `{items:[{itemId,title,quantity,unitAmountMinor,lineAmountMinor}],amountMinor,currency,expiresAt}` | `validateQuote` verifies requested menu items/quantities, safe-integer line arithmetic and total equality; expiration is normalized to ISO-8601. |
| Top-ups | `{offerId,title,amountMinor,currency,expiresAt}` | `validateQuote` binds the expected offer ID, validates positive safe-integer amount, currency and future expiry; title defaults to offer ID and is capped at 120 characters. |
| Services | `{amountMinor,currency,summary,expiresAt}` | `validateQuote` validates non-negative safe-integer amount, currency, non-empty summary capped at 1000 characters, and future expiry. |

All four validators construct fresh objects rather than returning arbitrary provider quote properties. Provider-only fields are therefore not part of these normalized quote projections.

## Action-by-action evidence

| Capability action | Observed successful return shape | Evidence / qualification |
|---|---|---|
| `media.search_catalog` | Array of public media items: `itemId,title,kind,summary,sourceId,accessType,sourceName` | `media.js` filters rights-valid items and maps through `publicItem`. |
| `media.view_details` | One public media item with the same public fields plus `sourceName` | `media.js` explicitly constructs this object. |
| `media.request_access` | `{created:boolean, access: Record}` | Replay and new authorization paths both return an access record. Record result contains sensitive `accessUrl`; customer projection must be purpose-specific. |
| `media.request_provider_options` | `{created:boolean, request: Record}` | Record result contains `options[]`; each option has `optionId,providerId,providerName,capability,amountMinor,currency,priceUnit,expiresAt,limitations[]`. Existing non-failed request returns `created:false`. |
| `media.approve_provider_option` | `{approved:true, providerBindingCreated:false, request: Record}` | Explicitly does not create a provider binding. |
| `topups.browse_offers` | Array of `{offerId,title,amountMinor,currency}` | Workflow validates and projects each provider offer. |
| `topups.request_quote` | `{created:boolean, order: Record, pending:boolean}` | Existing/idempotent reservation and fresh quote paths. Record result contains quote data when quoted. |
| `topups.confirm_order` | Top-up order `Record` | Returns the transitioned order record; status and provider reference are in the record. |
| `topups.track_order` | Top-up order `Record` | Returns current or reconciled record; may be unchanged while provider status is pending. |
| `topups.request_refund` | Top-up order `Record` | Returns the transitioned order record. |
| `store.browse_products` | Array of `{productId,title,description,priceMinor,currency,inStock}` | Workflow validates and projects catalog products. |
| `store.view_cart` | `{revision, items:[...]}` | Items contain product ID, title, quantity and, when product exists, unit amount/currency/stock; missing product is marked `unavailable:true`. |
| `store.add_to_cart` | `{items:[{productId,quantity}],revision:number,updatedAt:timestamp}` | The default `createStoreCatalog().setCartItem` implementation validates and normalizes items, increments the cart revision, and returns the persisted cart timestamp. `product-engine-service.js` uses this native catalog when no `adapters.store` override is supplied. A caller-supplied override is injectable, but its return shape is not runtime-validated; this row therefore documents the native default, not a guarantee for arbitrary overrides. Timestamp is PostgreSQL-driver-native (`Date` in the standard `pg` configuration; test fakes use an ISO string). |
| `store.remove_from_cart` | `{items:[{productId,quantity}],revision:number,updatedAt:timestamp|null}` | The default `createStoreCatalog().removeCartItem` implementation returns the normalized remaining cart, incremented revision, and persisted timestamp; if no cart exists it returns `{items:[],revision:0,updatedAt:null}`. `product-engine-service.js` uses this native catalog when no `adapters.store` override is supplied. A caller-supplied override is injectable, but its return shape is not runtime-validated; this row therefore documents the native default, not a guarantee for arbitrary overrides. Timestamp is PostgreSQL-driver-native (`Date` in the standard `pg` configuration; test fakes use an ISO string). |
| `store.request_checkout_quote` | `{created:boolean, order: Record, pending:boolean}` | Quote is stored under `order.result.quote`; pending is derived from quoting/reconciliation statuses. |
| `store.confirm_checkout` | Store order `Record` | Transition result; stock reservation may produce `awaiting_payment` or `failed`. |
| `store.create_payment` | Shared Payments workflow result: `{created:boolean,payment: Record}` | Delegates to `payments.handle(create_payment)`; no separate Store result contract. |
| `store.cancel_order` | Store order `Record` | Transition result; status may be cancelled or require reconciliation. |
| `store.track_order` | Store order `Record` | Returns current/reconciled order record. |
| `restaurant.browse_menu` | Array of `{itemId,title,description,priceMinor,currency,available}` | Workflow validates and projects menu entries. |
| `restaurant.request_order_quote` | `{created:boolean, order: Record, pending:boolean}` | Quote is stored under `order.result.quote`. |
| `restaurant.confirm_order` | Restaurant order `Record` | Transition result; status reflects accepted/rejected/reconciliation state. |
| `restaurant.track_order` | Restaurant order `Record` | Returns current/reconciled record, including when no provider status change is observed. |
| `restaurant.cancel_order` | Restaurant order `Record` | Transition result; may be cancellation-reconciliation-required. |
| `booking.search_availability` | Array of `{slotId:string,startsAt:string,endsAt:string,currency:string,amountMinor:integer}` | `validateSlot` rejects extra input by projection and returns exactly these five fields. `startsAt` and `endsAt` are normalized to ISO-8601 strings; currency is a three-letter uppercase code; amount is a non-negative safe integer. Results are capped at 100 slots. |
| `booking.request_reservation` | `{created:boolean, reservation: Record, pending?:boolean}` | Idempotent replay includes pending; new reservation returns created and record. |
| `booking.confirm_reservation` | Reservation `Record` | Transition result; may be confirmed, rejected, or confirmation-reconciliation-required. |
| `booking.reconcile_reservation` | Reservation `Record` | Returns unchanged record for pending/not-found or a transitioned record otherwise. |
| `booking.cancel_reservation` | Reservation `Record` | Transition result; may be cancelled, cancellation-rejected, or reconciliation-required. |
| `services.submit_request` | `{created:boolean, request: Record}` | Existing idempotent request or newly created request. |
| `services.request_quote` | Service request `Record` | Quote stored under `record.result.quote`. |
| `services.confirm_quote` | Service request `Record` | Transition result; provider status determines resulting state. |
| `services.track_request` | Service request `Record` | Returns unchanged record for pending/not-found or transitioned record otherwise. |
| `services.accept_delivery` | Service request `Record` | Transitions delivered to completed and records customer acceptance. |
| `support.open_ticket` | `{created:boolean, ticket: Record}` | Initial message is separately persisted; ticket record is returned. |
| `support.list_tickets` | Array of ticket `Record` objects | Bounded list from records repository. |
| `support.get_ticket` | `{ticket: Record, messages: MessageRecord[]}` | Messages are returned in chronological order. |
| `support.reply` | `{created:boolean, message: MessageRecord, ticketId:string}` | Message creation/replay wrapper; ticket status update is a separate side effect. |
| `support.escalate` | Ticket `Record` | Returns transitioned ticket record. |
| `support.close_ticket` | Ticket `Record` | Returns transitioned ticket record. |
| `payments.create_payment` | `{created:boolean, payment: PaymentRecord}` | Payment record result may include provider reference, checkout URL and provider status. Checkout URL is sensitive and must be exposed only through an approved payment projection. |
| `payments.reconcile_payment` | Payment `Record` | Returns current or transitioned payment record; linked Store order may also be transitioned atomically. |

| `custom.submit_requirements` | `{created:boolean, request: Record}` | New or idempotently recovered custom request; initial status is collecting requirements. |
| `custom.update_requirements` | Custom request `Record` | Transition result; updated requirements are stored in `record.result.updatedRequirements`. |
| `custom.submit_specification` | Custom request `Record` | Transition result; result contains the specification, SHA-256 digest, spec version and approval-required flag. |

## Implemented Store cart output projection

PR #99 adds `validateCartSnapshot` to `product-engine-workflows/store.js` and applies it to `store.add_to_cart`, `store.remove_from_cart`, and the cart read used by `store.view_cart`.

The normalized cart snapshot is exactly:
`{items:[{productId:string,quantity:integer}],revision:non-negative safe integer,updatedAt:ISO-8601 string|null}`.

The validator enforces at most 20 unique products, product IDs matching the Store identifier format, quantities from 1 through 99, and a non-negative safe-integer revision. A missing/null timestamp becomes null; a valid Date/string is normalized to ISO-8601. It constructs a new allowlisted object, so adapter-only fields are not returned. Invalid adapter results fail closed with an error.

Tests added in PR #99 cover Date/string timestamp normalization, null timestamps, adapter-field stripping, duplicate/invalid items, invalid revisions, and malformed timestamps. This closes the adapter-dependent output gap for the two cart mutation actions at the workflow boundary.

## Existing customer notification projection evidence

`product-engine-result-notification-format.js` is an event-specific message formatter, not a reusable JSON output-schema registry. It reads selected status paths and constructs customer messages instead of serializing the workflow result wholesale.

Existing tests verify these boundaries:
- Generic outcomes omit raw result properties such as access tokens and provider references.
- Media search/details omit `accessUrl`; a media access notification may include a validated temporary HTTPS URL only for an authorized free asset with a future expiry. Paid or invalid access results do not expose the URL.
- Pending payment notifications include `checkoutUrl` only after HTTPS, hostname, and no-embedded-credentials checks.
- Store cart notifications expose product labels and quantities without internal price/token fields.
- Booking availability notifications whitelist slot ID, times, price, and currency while omitting provider-only fields.

This is evidence of notification-level redaction, not proof that all 45 raw workflow results have a general-purpose customer-safe projection. The output-contract registry must remain separate from notification formatting and explicitly define per-action safe projections.


## Current customer output-contract and projection status

The versioned observed-shape registry in `product-engine-output-contracts.js` covers all 45 customer actions. The stacked implementation sequence adds the following layers:

- PR #99: validates and normalizes Store cart snapshots at the workflow boundary.
- PR #102: adds the initial booking availability and Store cart customer projections.
- PR #104: adds payment creation and media access projections with HTTPS/expiry checks.
- PR #106: adds support ticket/message projections.
- PR #108: adds the remaining 36 projections. Together, these changes define an explicit customer projection for all 45 registered customer actions.

The projection layer constructs allowlisted outputs and removes internal tenant/project/bot identifiers, idempotency keys, provider references, and arbitrary raw payload/result fields unless a specific action projection explicitly permits a validated customer-facing field. Many record-returning actions intentionally expose only record ID, status, and normalized timestamps; this is a conservative first contract, not a promise that every business-specific quote or specification detail is exposed.

## Strict customer output JSON Schemas

The branch `feat/strict-customer-output-schemas` adds `product-engine-output-schemas.js`, using JSON Schema Draft 2020-12. It defines one strict schema for each of the 45 customer actions and no schema for privileged/internal actions. Object schemas reject undeclared properties; shared persisted-record, support, payment, catalog, cart, provider-option, and booking-slot shapes are reused across actions.

The versioned output-contract registry now carries the matching `outputSchema` and `outputSchemaStatus: defined`. The Universal Capability Adapter exposes these schemas for customer capabilities. They describe the already-projected customer-safe result, not raw provider or repository results.

These schemas are currently contract metadata; a general-purpose runtime JSON Schema validator has not been integrated. Existing projection functions remain responsible for allowlisting, normalization, and sensitive-field filtering. Every capability still has `dispatchAllowed: false`; defining output schemas does not authorize execution or create side effects.

## Remaining implementation gates

1. Add conformance tests that validate representative outputs from all 45 projection paths against their published JSON Schemas.
2. Integrate a bounded schema-validation step at the customer-output boundary, or prove that the existing per-action projection validators enforce equivalent constraints before serialization.
3. Keep capability dispatch disabled until approval, runtime readiness, tenant ownership, execution leases/fencing, and delivery gates are independently verified end-to-end.
4. Run the full GitHub Actions matrix on the exact implementation head. No Neon writes, production calls, deployment, or provider configuration are part of this work.

## Initial reusable customer-safe projections

The branch `feat/customer-safe-output-projections` adds `product-engine-customer-projections.js` and begins with two narrow, source-backed projections:

- `booking.search_availability`: accepts at most 100 normalized slots; validates slot IDs, canonical UTC timestamps, chronological start/end, ISO currency codes, and non-negative safe-integer minor-unit amounts. Returns only `slotId`, `startsAt`, `endsAt`, `currency`, and `amountMinor`.
- `store.view_cart`: validates revision and a maximum of 20 unique items, validates quantities and any supplied display/price/availability fields, and returns only the explicit customer-facing allowlist. Adapter-only properties are discarded.

The Telegram result formatter now consumes these projections for the corresponding actions and fails closed on malformed data. The Universal Capability Adapter distinguishes these two defined projections from the remaining pending actions. This does not make the entire 45-action catalog safe, does not define a strict JSON Schema, and does not project payment/media access URLs or persisted-record envelopes.

The next safe-projection work should prioritize record-based actions with explicit per-record allowlists, beginning with payment and media outputs. Never expose provider references, raw payment records, media access URLs, tenant identifiers, or arbitrary payload/result objects by generic serialization.


## Payment and media access customer-safe projections

The branch `feat/payment-media-customer-safe-projections` extends the explicit projection layer to three sensitive customer actions:

- `payments.create_payment` and `store.create_payment`: preserve only the envelope's `created` flag and payment record `id`/ `status`. A checkout URL is included only when it is a bounded, parseable HTTPS URL without embedded credentials. Provider references, payment payloads, tenant/client fields, and all other record result fields are discarded.
- `media.request_access`: preserve only the envelope's `created` flag and access record `id`/ `status`. For an authorized free asset, include only a valid HTTPS access URL and a future expiry normalized to UTC. Paid access never exposes a URL. Rights references, source identifiers, raw payloads, and other persisted result fields are discarded.

The Telegram result formatter now consumes these projections before status detection or message construction. Invalid envelopes, malformed URLs, credential-bearing URLs, and expired free-media links fail closed. The output-contract registry marks only these three additional actions as `customer_projection_defined`; all other unprojected customer actions remain pending. This is still not a complete 45-action customer serializer or strict output JSON Schema.

The checkout and media access URLs are capability-bearing links: they are intentionally exposed only in the corresponding customer notification after validation. They must not be copied into generic logs, analytics, or unrelated result payloads. No provider connection, payment request, media-provider call, Neon write, or deployment is part of this projection work.


## Support ticket and message customer-safe projections

The branch `feat/support-customer-safe-output-projections` adds explicit allowlist projections for four support customer actions:

- `support.open_ticket`: preserve the creation flag and a ticket projection containing only ID, status, subject, category, message count, and normalized creation/update timestamps when present.
- `support.list_tickets`: accept at most 50 persisted support-ticket records and project only the same customer-facing ticket fields.
- `support.get_ticket`: project one ticket and at most 50 messages. Message projections contain only ID, status, ticket ID, sender type, body, and normalized timestamps.
- `support.reply`: preserve the creation flag, safe message projection, and ticket ID.

The projection rejects wrong record types, invalid IDs/statuses, invalid ticket categories, malformed message bodies/sender types, and oversized collections. It strips tenant/client/project/bot identifiers, idempotency keys, raw result metadata, and unrelated persisted fields. The result notification formatter consumes these projections before status detection. Other support actions, including escalation and closure, remain pending; this does not establish a generic serializer for all persisted records or all 45 customer actions.

Source evidence: `product-engine-workflows/support.js` defines the support ticket/message record types, the exact customer payload fields, and the list/detail/reply return shapes. `product-engine-records.js` confirms that persisted records also contain tenant identifiers, bot identifiers, idempotency keys, raw payload/result JSON, and timestamps; these are not safe to expose wholesale. Unit and formatter tests exercise allowlisting, invalid record rejection, collection bounds, and removal of internal fields.

No database schema or records were changed. No Neon DDL/DML/GRANT/migrations, production writes, provider calls, or deployment are part of this work.
