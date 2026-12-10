# Customer project estimate contract

## Purpose

The customer project estimate module defines a deterministic, auditable estimate envelope for customer-facing project planning and emits the same review-status fields consumed by the existing customer estimate persistence workflow. It is additive and does not start work, call providers, reserve budget, provision infrastructure, deploy, or write to hosted databases.

## Inputs and evidence

- Confirmed, missing, and unsupported requirements are kept separate.
- Work-plan tasks carry minimum/maximum durations and explicit dependencies. Total duration is calculated from the dependency critical path; cycles and unknown dependencies are rejected.
- Labor rates, AI model prices, and infrastructure/service prices must be supplied by an authorized planning configuration. Every price must identify its currency and source. A confirmed price also requires a valid verification timestamp.
- AI cost is calculated from minimum/maximum input/output token forecasts and minimum/maximum per-million-token rates.
- Infrastructure cost is quantity multiplied by billing periods and unit-price range.
- Costs are separated into confirmed and estimated ranges and grouped by payer (factory, customer, or shared). AI provider usage is always factory-paid and cannot be assigned as a direct customer charge. Contingency is classified as estimated and carried by the factory; it requires a written rationale when non-zero.
- Callers must enumerate all expected line items in expectedCostItems. Missing price inputs and expected items omitted from the supplied breakdown are listed explicitly. The result is marked incomplete rather than inventing a price.
- All totals use one declared currency. No implicit FX conversion is performed. The model reports cost basis and payer responsibility; it does not calculate a customer selling price, subscription fee, or margin.

## Safety and approval

A complete result uses the canonical persistence contract: status is ready_for_customer_review and customerApprovalAllowed is true. An incomplete result uses needs_inputs and customerApprovalAllowed is false. Both retain the approval envelope; executionAllowed is always false. A ready estimate is a reviewable proposal, not an authorization to execute. The ready result is integration-tested against the existing versioned project_customer_estimates persistence entry point. The Telegram project-estimate intake now uses this contract after the existing design and construction approvals, derives confirmed requirements and blocking questions from the approved analysis, and renders totals by payer. The existing versioned save, chunked delivery, resend, customer decision, and separate execution-authorization flow remain in place. The caller must preserve source inputs and their versions so a changed scope or price catalog can invalidate the estimate.

## Current limitations

The Telegram intake accepts the contract fields directly: currency, expectedCostItems, workPlan, labor, aiUsage, infrastructure, contingency, risks, and assumptions. It does not provide an administrative editor for pricing and effort catalogs. It does not contain Syria-specific rates, server prices, or payment-provider fees. Those values must be verified and configured before a complete customer estimate can be shown.
