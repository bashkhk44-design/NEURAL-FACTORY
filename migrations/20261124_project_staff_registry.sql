-- Persistent, tenant-scoped staff permissions with revocation and audit history.
BEGIN;

CREATE TABLE IF NOT EXISTS project_staff (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  telegram_user_id BIGINT NOT NULL CHECK (telegram_user_id > 0),
  permissions JSONB NOT NULL CHECK (
    jsonb_typeof(permissions) = 'array'
    AND jsonb_array_length(permissions) BETWEEN 1 AND 5
  ),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  granted_by_telegram_user_id BIGINT NOT NULL CHECK (granted_by_telegram_user_id > 0),
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT project_staff_project_user_uq UNIQUE (project_id, telegram_user_id),
  CONSTRAINT project_staff_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE,
  CONSTRAINT project_staff_revocation_consistency
    CHECK ((is_active = TRUE AND revoked_at IS NULL) OR
           (is_active = FALSE AND revoked_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS project_staff_active_lookup_idx
  ON project_staff(project_id, client_id, telegram_user_id)
  WHERE is_active = TRUE;

COMMIT;
