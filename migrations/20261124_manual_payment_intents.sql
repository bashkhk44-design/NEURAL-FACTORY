-- Tenant-scoped manual payment intents; settlement requires owner/staff evidence.
BEGIN;

CREATE TABLE IF NOT EXISTS manual_payment_intents (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  payment_record_id BIGINT NOT NULL,
  idempotency_key TEXT NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{8,120}$'),
  provider_reference TEXT NOT NULL CHECK (length(provider_reference) BETWEEN 1 AND 180),
  amount_minor BIGINT NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status TEXT NOT NULL CHECK (status IN ('pending','succeeded','failed')),
  evidence_reference TEXT,
  failure_reason TEXT,
  updated_by_telegram_user_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT manual_payment_intents_record_uq UNIQUE (payment_record_id),
  CONSTRAINT manual_payment_intents_project_idempotency_uq UNIQUE (project_id, idempotency_key),
  CONSTRAINT manual_payment_intents_project_provider_uq UNIQUE (project_id, provider_reference),
  CONSTRAINT manual_payment_intents_request_owner_fk
    FOREIGN KEY (payment_record_id, project_id, client_id)
    REFERENCES product_engine_records(id, project_id, client_id) ON DELETE CASCADE,
  CONSTRAINT manual_payment_intents_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE,
  CONSTRAINT manual_payment_intents_completion_consistency CHECK (
    (status <> 'succeeded' OR length(btrim(COALESCE(evidence_reference, ''))) > 0)
    AND (status <> 'failed' OR length(btrim(COALESCE(failure_reason, ''))) > 0)
  )
);

CREATE INDEX IF NOT EXISTS manual_payment_intents_status_idx
  ON manual_payment_intents(project_id, client_id, status, created_at);

COMMIT;
