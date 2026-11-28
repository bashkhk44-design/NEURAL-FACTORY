# Media Engine Acceptance Record

**Status: NOT ACCEPTED — `contract_only`, `ready=false`.**

This record deliberately does not promote Media to customer-ready. PR #87 added customer catalog details and authorized free-access delivery. PR #88 adds owner Telegram catalog administration. Neither change proves a live external content provider, an actual provider binding, or production delivery.

## Current native capability

- The native PostgreSQL catalog is the default `media` adapter in `product-engine-service.js`; no external provider credential is required to register, search, or inspect owner-curated assets.
- Optional provider discovery is isolated behind `mediaProviders.discoverOptions`. The workflow validates and presents bounded cost/expiry/limitations, stores an idempotent request, and requires explicit confirmation from the same Telegram customer who requested the options before recording `customer_approved`. Provider request records are tenant-scoped and requester-bound. Customer approval does not bind or connect an account; a separately authorized binding workflow and credentials are still required.
- Owners register sources with an explicit rights basis, evidence reference, territory list, and validity window. Sources start `pending` and must be approved before catalog visibility.
- Assets are tenant/project scoped, HTTPS-only, and have a mandatory future expiry.
- Customer search, details, and access resolution re-check source approval, rights basis, rights reference, territory, validity window, asset activation, and expiry.
- Private access URLs are excluded from search and details. The URL is returned only after the access workflow has verified the current asset and rights.
- Paid media remains blocked until a verified payment path exists.
- Repeated access requests use the product-engine idempotency record and revalidate the current asset before replaying a URL.

## Evidence and remaining acceptance gates

| Requirement | Evidence currently present | Status |
|---|---|---|
| Owner-only source registration and approval | `media-catalog.js`, `product-engine-telegram-authorizers.js`, `product-engine-media-owner-telegram.js` | Implemented; PR #88 CI pending |
| Tenant/project isolation | `test/media-catalog.integration.test.js` (disposable PostgreSQL) | Existing integration coverage |
| Search and details hide private URLs | `product-engine-workflows/media.js`, `test/product-engine-media.test.js` | Unit and PostgreSQL coverage |
| Rights/territory/expiry checks | `media-catalog.js`, `product-engine-workflows/media.js`, `test/media-catalog.integration.test.js` now verifies expired PostgreSQL assets disappear from resolution/search | **Unit and PostgreSQL coverage added** |
| Authorized free access and idempotent replay | `test/media-catalog.integration.test.js`, `test/product-engine-media.test.js` | Existing coverage |
| Paid access | Unit and PostgreSQL integration assert paid assets are rejected until verified payment exists | **Safely blocked; not an accepted paid flow** |
| Provider discovery, quote presentation, explicit customer consent and retry | Optional `mediaProviders.discoverOptions`, idempotent `request_provider_options`, `approve_provider_option`, retry from `discovery_failed`; unit/schema/notification tests plus `test/media-provider-consent.integration.test.js` for persistence, tenant and requester isolation, retry, and no-bind behavior | **Implemented behind optional adapter; CI execution pending** |
| Provider connection/binding and live provider failure/retry | No live provider adapter or binding/credential workflow; no real provider used | **Not implemented; intentionally no automatic binding** |
| Customer Telegram full journey on PostgreSQL/outbox | `test/product-engine-media-telegram-acceptance.integration.test.js` covers search, details, confirmed access, provider options, requester-bound approval, and notification delivery through the durable outbox | **Expanded; final CI pending** |
| Owner Telegram PostgreSQL integration | `test/media-owner-telegram.integration.test.js` validates source registration, approval, asset persistence, invalid territories, expired assets, private URL redaction, and outsider rejection; explicitly added to database-migration CI | **Added; CI execution pending** |
| Independent acceptance evidence and readiness promotion | No complete acceptance bundle | **Not accepted** |

## Provider boundary

The native owner-curated catalog is usable without connecting a third-party provider. External provider integrations are optional adapters, not prerequisites for the native catalog.

A request that cannot be fulfilled by the native catalog must not silently select or connect a provider. Before any provider integration is enabled, the factory must present the provider/capability, scope, price or cost basis, and material limitations, then obtain explicit customer approval. The provider quote/consent workflow is not yet implemented and is an acceptance blocker; no provider credentials or live accounts are used here.

## Required before changing readiness

1. Complete and pass PR #88, including owner authorization tests and disposable PostgreSQL integration for source creation, approval, and asset registration.
2. Add a separately authorized provider-binding workflow only when a customer explicitly requests it and an owner-approved provider credential path exists.
3. Add deterministic tests for provider unavailable/timeout/retry, URL expiry, paid-access denial, and idempotent replay after asset/rights changes.
4. Complete PostgreSQL-backed Telegram tests for search, details, access confirmation, authorization, and notification delivery.
5. Record exact CI run IDs and head SHA for all four required checks.
6. Only then review the acceptance matrix and consider changing `implementationStatus` or `ready`. Until then, keep `contract_only` and `ready=false`.

## Safety boundary

No production database, shared Neon database, real provider, real Telegram bot, secret, or deployment was used to create this record. PostgreSQL integration must run only against the disposable CI database.
