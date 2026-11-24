-- Shared tenant-scoped records for the nine active product engines.
-- Additive only. This migration is not applied automatically by this change.
BEGIN;

-- Ensure the composite ownership target exists even when the core schema was bootstrapped separately.
CREATE UNIQUE INDEX IF NOT EXISTS client_projects_id_client_id_uq
  ON client_projects(id, client_id);

CREATE TABLE IF NOT EXISTS product_engine_records (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  product_key TEXT NOT NULL CHECK (product_key IN (
    'media','topups','store','restaurant','booking',
    'services','support','payments','custom'
  )),
  record_type TEXT NOT NULL CHECK (record_type ~ '^[a-z][a-z0-9_]{1,63}$'),
  status TEXT NOT NULL CHECK (status ~ '^[a-z][a-z0-9_]{1,63}$'),
  idempotency_key TEXT,
  actor_telegram_user_id BIGINT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  result JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(result) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (idempotency_key IS NULL OR idempotency_key ~ '^[A-Za-z0-9_-]{8,120}$'),
  CONSTRAINT product_engine_records_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS product_engine_records_idempotency_uq
  ON product_engine_records(project_id, product_key, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS product_engine_records_project_recent_idx
  ON product_engine_records(project_id, product_key, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS product_engine_records_status_idx
  ON product_engine_records(project_id, product_key, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS product_engine_records_client_project_idx
  ON product_engine_records(client_id, project_id);

INSERT INTO schema_migrations(version, description)
VALUES (
  '20261123_product_engine_records',
  'Add tenant-scoped idempotent records and lifecycle storage for active product engines'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
