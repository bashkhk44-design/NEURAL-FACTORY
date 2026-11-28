# Media Engine Acceptance Record

**Status: NOT ACCEPTED — `contract_only`, `ready=false`.**

This record distinguishes the native owner-curated catalog from optional external-provider integration. PR #87 added customer details and authorized free-access delivery. PR #88 added owner Telegram catalog administration and an optional provider quote/consent workflow. Neither proves live external-provider binding, paid delivery, or production operation. No readiness promotion is authorized by these merges.

## Current native capability

- The native PostgreSQL catalog is the default `media` adapter; owners can register rights-attested sources, approve them, and register HTTPS assets without connecting a third-party provider.
- Sources are tenant/project scoped and require a rights basis, evidence reference, territories, and validity window. Assets require future expiry.
- Search, details, and access resolution re-check source approval, rights, territory, validity, activation, and expiry. Private access URLs are excluded from search/details.
- Free access requires explicit customer confirmation, current rights validation, and an expiring HTTPS URL. Idempotent replay revalidates the asset and recorded authorization.
- Paid access remains blocked without verified payment.
- Optional provider discovery validates and presents quotes, records requests idempotently, supports retry after discovery failure, and requires explicit approval from the same requesting Telegram user. Approval records consent only; it does not connect or bind a provider.

## Evidence after PR #88

| Requirement | Evidence | Status |
|---|---|---|
| Owner-only Telegram source/asset administration | `product-engine-media-owner-telegram.js`; `test/media-owner-telegram.integration.test.js` | Implemented; PostgreSQL integration passed in CI |
| Tenant/project isolation and rights/territory/expiry enforcement | `test/media-catalog.integration.test.js` | Unit and disposable-PostgreSQL coverage passed |
| Search/details URL redaction and authorized free access | `test/product-engine-media.test.js`; `test/product-engine-media-telegram-acceptance.integration.test.js` | Covered; disposable-PostgreSQL Telegram journey passed |
| Paid access | Unit and PostgreSQL assertions reject paid access without verified payment | Safely blocked; paid delivery is not accepted |
| Provider quote discovery, explicit consent, requester binding, retry, and no-bind behavior | `test/media-provider-consent.integration.test.js`; Telegram outbox acceptance test | Implemented behind optional adapter; CI passed |
| Required CI for PR #88 | Run `46102285578`, head `96cf803020c24ba81a2cfc1fe656832ffe44653f` | All four required jobs passed; PR #88 merged as `ea50b222b596c70bd42706c258420dfe4677f4d0` |
| Live provider connection/binding and provider-side fulfillment | No live provider or separately authorized binding/credential workflow | Not implemented; no real provider was used |
| Complete independent acceptance bundle and readiness review | This record plus remaining gates below | Not accepted; keep `contract_only` and `ready=false` |

## Remaining gates

1. Add deterministic tests for provider timeout/unavailable recovery, expired access URL handling, and idempotent replay after rights or asset changes; verify whether existing tests cover each case before adding duplicates.
2. Complete a review of the PostgreSQL-backed Telegram acceptance evidence, including owner authorization, search, details, explicit access confirmation, durable notification, and no private URL leakage.
3. Record exact CI run IDs and head SHAs for the final acceptance bundle.
4. Review the complete acceptance matrix. Only then consider readiness changes, and only for capabilities actually proven.

External provider binding, credentials, and paid fulfillment are separate capabilities. Do not implement or enable them without an explicit request, owner-approved credential path, and a separately reviewed authorization flow. They are not implied by customer consent to a quote.

## Safety boundary

No production database, shared Neon database, real provider, real Telegram bot, secret, or deployment was used. PostgreSQL integration must run only against disposable CI databases.
