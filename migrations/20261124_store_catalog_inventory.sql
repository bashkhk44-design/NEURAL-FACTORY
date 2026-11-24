-- Native tenant-scoped store catalog, quote snapshots, and stock reservations.
-- All checkout and inventory mutations are transactional and idempotent.
BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS product_engine_records_id_project_client_uq
  ON product_engine_records(id, project_id, client_id);

CREATE TABLE IF NOT EXISTS store_products (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  product_code TEXT NOT NULL CHECK (product_code ~ '^[A-Za-z0-9_-]{1,80}$'),
  title TEXT NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 120),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 500),
  price_minor BIGINT NOT NULL CHECK (price_minor BETWEEN 0 AND 9007199254740991),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  available_quantity INTEGER NOT NULL DEFAULT 0
    CHECK (available_quantity BETWEEN 0 AND 100000000),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT store_products_project_code_uq UNIQUE (project_id, product_code),
  CONSTRAINT store_products_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS store_products_catalog_idx
  ON store_products(project_id, is_active, title, product_code);

CREATE TABLE IF NOT EXISTS store_checkout_quotes (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  idempotency_key TEXT NOT NULL
    CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{8,120}$'),
  request_hash TEXT NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  quote JSONB NOT NULL CHECK (jsonb_typeof(quote) = 'object'),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT store_checkout_quotes_idempotency_uq
    UNIQUE (project_id, idempotency_key),
  CONSTRAINT store_checkout_quotes_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS store_checkout_quotes_expiry_idx
  ON store_checkout_quotes(project_id, expires_at);

CREATE TABLE IF NOT EXISTS store_stock_reservations (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  order_record_id BIGINT NOT NULL,
  idempotency_key TEXT NOT NULL
    CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{8,120}$'),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'out_of_stock', 'released')),
  reservation_reference TEXT UNIQUE,
  items JSONB NOT NULL CHECK (
    jsonb_typeof(items) = 'array' AND jsonb_array_length(items) BETWEEN 1 AND 20
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT store_stock_reservations_order_uq UNIQUE (order_record_id),
  CONSTRAINT store_stock_reservations_idempotency_uq
    UNIQUE (project_id, idempotency_key),
  CONSTRAINT store_stock_reservations_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE,
  CONSTRAINT store_stock_reservations_order_owner_fk
    FOREIGN KEY (order_record_id, project_id, client_id)
    REFERENCES product_engine_records(id, project_id, client_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS store_stock_reservations_status_idx
  ON store_stock_reservations(project_id, status, updated_at DESC);

COMMIT;
