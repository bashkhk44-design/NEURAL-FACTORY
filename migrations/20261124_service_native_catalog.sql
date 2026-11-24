-- Tenant-scoped native service catalog and owner-operated fulfilment queue.
BEGIN;

CREATE TABLE IF NOT EXISTS service_catalog (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  service_code TEXT NOT NULL CHECK (service_code ~ '^[A-Za-z0-9_-]{1,100}$'),
  title TEXT NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 160),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
  amount_minor BIGINT NOT NULL CHECK (amount_minor BETWEEN 0 AND 9007199254740991),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT service_catalog_project_code_uq UNIQUE (project_id, service_code),
  CONSTRAINT service_catalog_id_owner_uq UNIQUE (id, project_id, client_id),
  CONSTRAINT service_catalog_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS service_work_items (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  service_id BIGINT NOT NULL,
  request_record_id BIGINT NOT NULL,
  idempotency_key TEXT NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{8,120}$'),
  provider_reference TEXT NOT NULL CHECK (length(provider_reference) BETWEEN 1 AND 180),
  status TEXT NOT NULL CHECK (status IN ('accepted','in_progress','delivered','rejected')),
  updated_by_telegram_user_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT service_work_items_request_uq UNIQUE (request_record_id),
  CONSTRAINT service_work_items_project_idempotency_uq UNIQUE (project_id, idempotency_key),
  CONSTRAINT service_work_items_project_provider_uq UNIQUE (project_id, provider_reference),
  CONSTRAINT service_work_items_service_owner_fk
    FOREIGN KEY (service_id, project_id, client_id)
    REFERENCES service_catalog(id, project_id, client_id) ON DELETE CASCADE,
  CONSTRAINT service_work_items_request_owner_fk
    FOREIGN KEY (request_record_id, project_id, client_id)
    REFERENCES product_engine_records(id, project_id, client_id) ON DELETE CASCADE,
  CONSTRAINT service_work_items_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS service_work_items_queue_idx
  ON service_work_items(project_id, client_id, status, created_at);

COMMIT;
