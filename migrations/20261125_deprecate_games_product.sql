-- Retire the legacy games product from new project selection without deleting its history or source files.
-- This migration is additive and must be applied only through the approved migration workflow.
BEGIN;

INSERT INTO product_catalog(product_key, version, display_name, description, status)
VALUES (
  'games',
  1,
  'Games',
  'Legacy product retained for historical compatibility; unavailable for new projects',
  'deprecated'
)
ON CONFLICT (product_key, version) DO UPDATE
SET status = 'deprecated';

INSERT INTO schema_migrations(version, description)
VALUES (
  '20261125_deprecate_games_product',
  'Deprecate the legacy games product while retaining its historical records and source files'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
