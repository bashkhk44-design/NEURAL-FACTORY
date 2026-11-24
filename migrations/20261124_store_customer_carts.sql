-- Durable, tenant-scoped customer shopping carts for Store.
-- Cart mutations are serialized per project/customer and never trust client prices.
BEGIN;

CREATE TABLE IF NOT EXISTS store_customer_carts (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  telegram_user_id TEXT NOT NULL CHECK (telegram_user_id ~ '^[0-9]{1,20}$'),
  items JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (
    jsonb_typeof(items) = 'array' AND jsonb_array_length(items) <= 20
  ),
  revision BIGINT NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT store_customer_carts_customer_uq
    UNIQUE (project_id, client_id, telegram_user_id),
  CONSTRAINT store_customer_carts_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS store_customer_carts_updated_idx
  ON store_customer_carts(project_id, updated_at DESC);

COMMIT;
