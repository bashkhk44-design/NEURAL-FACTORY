-- Extend the allowlisted project staff permission array for manual payment settlement.
BEGIN;

ALTER TABLE project_staff
  DROP CONSTRAINT IF EXISTS project_staff_permissions_check_v2;

ALTER TABLE project_staff
  ADD CONSTRAINT project_staff_permissions_check_v3
  CHECK (
    jsonb_typeof(permissions) = 'array'
    AND jsonb_array_length(permissions) BETWEEN 1 AND 7
  );

COMMIT;
