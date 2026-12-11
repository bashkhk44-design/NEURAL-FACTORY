-- Register the first independently executable Store capability.
-- This is additive and does not approve any project profile or enable deployments.
BEGIN;

INSERT INTO capability_definitions (
  capability_key, version, display_name, description,
  config_schema, acceptance_contract
)
VALUES (
  'browse_products', 1, 'Browse products',
  'Read-only listing of active products from the native project-scoped Store catalog.',
  '{"type":"object","additionalProperties":false}'::jsonb,
  '{"readOnly":true,"acceptanceEvidence":["test.store.telegram-postgres-acceptance"]}'::jsonb
)
ON CONFLICT (capability_key, version) DO NOTHING;

INSERT INTO product_capabilities (
  product_key, product_version, capability_key, capability_version,
  required, default_enabled
)
VALUES ('store', 1, 'browse_products', 1, FALSE, FALSE)
ON CONFLICT (product_key, product_version, capability_key, capability_version) DO NOTHING;

INSERT INTO schema_migrations(version, description)
VALUES (
  '20261211_store_browse_capability',
  'Register the independently executable read-only Store browse capability'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
