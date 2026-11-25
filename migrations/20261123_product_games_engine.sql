-- Retired compatibility migration for the legacy Games product.
-- NEURAL-FACTORY supports nine active product engines; Games is not provisioned.
-- Keep this numbered migration as a no-op so the reviewed migration inventory
-- remains stable. Historical Games data and source files are not deleted.
BEGIN;

SELECT 1;

COMMIT;
