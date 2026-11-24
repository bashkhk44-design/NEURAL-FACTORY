-- Tenant-scoped native restaurant menu and idempotent order quote snapshots.
BEGIN;

CREATE TABLE IF NOT EXISTS restaurant_menu_items (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  item_code TEXT NOT NULL CHECK (item_code ~ '^[A-Za-z0-9_-]{1,80}$'),
  title TEXT NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 120),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 300),
  category TEXT NOT NULL DEFAULT '' CHECK (length(category) <= 60),
  price_minor BIGINT NOT NULL CHECK (price_minor BETWEEN 1 AND 9007199254740991),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  available BOOLEAN NOT NULL DEFAULT TRUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT restaurant_menu_items_project_code_uq UNIQUE (project_id, item_code),
  CONSTRAINT restaurant_menu_items_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS restaurant_menu_items_catalog_idx
  ON restaurant_menu_items(project_id, is_active, category, title, item_code);

CREATE TABLE IF NOT EXISTS restaurant_order_quotes (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  order_record_id BIGINT NOT NULL,
  idempotency_key TEXT NOT NULL
    CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{8,120}$'),
  request_hash TEXT NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  quote JSONB NOT NULL CHECK (jsonb_typeof(quote) = 'object'),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT restaurant_order_quotes_idempotency_uq
    UNIQUE (project_id, idempotency_key),
  CONSTRAINT restaurant_order_quotes_order_uq UNIQUE (order_record_id),
  CONSTRAINT restaurant_order_quotes_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE,
  CONSTRAINT restaurant_order_quotes_order_owner_fk
    FOREIGN KEY (order_record_id, project_id, client_id)
    REFERENCES product_engine_records(id, project_id, client_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS restaurant_order_quotes_expiry_idx
  ON restaurant_order_quotes(project_id, expires_at);

COMMIT;
