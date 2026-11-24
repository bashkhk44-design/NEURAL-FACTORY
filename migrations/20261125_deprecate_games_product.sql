-- Retire the legacy games product from new project selection without deleting its history or source files.
-- This migration is additive and must be applied only through the approved migration workflow.
BEGIN;

UPDATE product_catalog
SET status = 'deprecated'
WHERE product_key = 'games'
  AND status = 'active';

INSERT INTO schema_migrations(version, description)
VALUES (
  '20261125_deprecate_games_product',
  'Deprecate the legacy games product while retaining its historical records and source files'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
