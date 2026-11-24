-- Tenant-scoped top-up offers, immutable quote snapshots, and manual fulfilment/refund queue.
BEGIN;

CREATE TABLE IF NOT EXISTS topup_offers (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  offer_code TEXT NOT NULL CHECK (offer_code ~ '^[A-Za-z0-9_-]{1,120}$'),
  title TEXT NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 120),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 500),
  amount_minor BIGINT NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT topup_offers_project_code_uq UNIQUE (project_id, offer_code),
  CONSTRAINT topup_offers_id_owner_uq UNIQUE (id, project_id, client_id),
  CONSTRAINT topup_offers_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS topup_quotes (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  offer_id BIGINT NOT NULL,
  idempotency_key TEXT NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{8,120}$'),
  request_hash TEXT NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  quote JSONB NOT NULL CHECK (jsonb_typeof(quote) = 'object'),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT topup_quotes_project_idempotency_uq UNIQUE (project_id, idempotency_key),
  CONSTRAINT topup_quotes_offer_owner_fk
    FOREIGN KEY (offer_id, project_id, client_id)
    REFERENCES topup_offers(id, project_id, client_id) ON DELETE CASCADE,
  CONSTRAINT topup_quotes_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS topup_work_items (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  offer_id BIGINT NOT NULL,
  request_record_id BIGINT NOT NULL,
  idempotency_key TEXT NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{8,120}$'),
  provider_reference TEXT NOT NULL CHECK (length(provider_reference) BETWEEN 1 AND 180),
  status TEXT NOT NULL CHECK (status IN ('pending','fulfilled','failed')),
  completion_reference TEXT,
  failure_reason TEXT,
  refund_status TEXT CHECK (refund_status IN ('pending','refunded','rejected')),
  refund_reference TEXT,
  updated_by_telegram_user_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT topup_work_items_request_uq UNIQUE (request_record_id),
  CONSTRAINT topup_work_items_project_idempotency_uq UNIQUE (project_id, idempotency_key),
  CONSTRAINT topup_work_items_project_provider_uq UNIQUE (project_id, provider_reference),
  CONSTRAINT topup_work_items_offer_owner_fk
    FOREIGN KEY (offer_id, project_id, client_id)
    REFERENCES topup_offers(id, project_id, client_id) ON DELETE CASCADE,
  CONSTRAINT topup_work_items_request_owner_fk
    FOREIGN KEY (request_record_id, project_id, client_id)
    REFERENCES product_engine_records(id, project_id, client_id) ON DELETE CASCADE,
  CONSTRAINT topup_work_items_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE,
  CONSTRAINT topup_work_items_completion_consistency CHECK (
    (status <> 'fulfilled' OR length(btrim(COALESCE(completion_reference, ''))) > 0)
    AND (status <> 'failed' OR length(btrim(COALESCE(failure_reason, ''))) > 0)
    AND (refund_status <> 'refunded' OR length(btrim(COALESCE(refund_reference, ''))) > 0)
  )
);

CREATE INDEX IF NOT EXISTS topup_work_items_queue_idx
  ON topup_work_items(project_id, client_id, status, created_at);

CREATE INDEX IF NOT EXISTS topup_quotes_expiry_idx
  ON topup_quotes(project_id, expires_at);

COMMIT;
