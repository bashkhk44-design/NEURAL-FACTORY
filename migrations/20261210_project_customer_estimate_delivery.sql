-- Durable, ordered Telegram delivery state for customer estimates.
-- Uncertain sends are never retried automatically because Telegram may have accepted them.
BEGIN;

CREATE TABLE project_customer_estimate_delivery_parts (
  estimate_id BIGINT NOT NULL REFERENCES project_customer_estimates(id) ON DELETE CASCADE,
  estimate_sha256 TEXT NOT NULL CHECK (estimate_sha256 ~ '^[a-f0-9]{64}$'),
  customer_telegram_id BIGINT NOT NULL CHECK (customer_telegram_id > 0),
  part_index INTEGER NOT NULL CHECK (part_index >= 0),
  part_count INTEGER NOT NULL CHECK (part_count BETWEEN 1 AND 100 AND part_index < part_count),
  message_text TEXT NOT NULL CHECK (length(message_text) BETWEEN 1 AND 3500),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'confirmed', 'uncertain')),
  telegram_message_id BIGINT,
  attempted_at TIMESTAMPTZ,
  confirmed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (estimate_id, part_index),
  CHECK (
    (status = 'confirmed' AND confirmed_at IS NOT NULL)
    OR
    (status <> 'confirmed' AND confirmed_at IS NULL)
  )
);

CREATE INDEX project_customer_estimate_delivery_status_idx
  ON project_customer_estimate_delivery_parts(estimate_id, part_index, status);

COMMIT;
