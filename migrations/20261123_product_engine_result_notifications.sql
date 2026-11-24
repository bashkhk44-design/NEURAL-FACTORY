-- Durable, tenant-scoped customer result notifications with independent fenced delivery leases.
-- Additive only. Apply through the checksum-verified migration runner.
BEGIN;

ALTER TABLE product_engine_conversation_outbox
  ADD CONSTRAINT product_engine_conversation_outbox_notification_scope_uq
  UNIQUE (id, bot_id, project_id, client_id, telegram_user_id);

CREATE TABLE product_engine_result_notifications (
  id BIGSERIAL PRIMARY KEY,
  source_dispatch_outbox_id BIGINT NOT NULL,
  session_id BIGINT NOT NULL,
  bot_id BIGINT NOT NULL,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  telegram_user_id BIGINT NOT NULL CHECK (telegram_user_id > 0),
  notification_kind TEXT NOT NULL
    CHECK (notification_kind ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  payload JSONB NOT NULL CHECK (
    jsonb_typeof(payload) = 'object'
    AND payload ? 'resultId'
    AND payload ? 'status'
    AND payload ? 'message'
    AND jsonb_typeof(payload->'resultId') = 'string'
    AND jsonb_typeof(payload->'status') = 'string'
    AND jsonb_typeof(payload->'message') = 'string'
    AND payload->>'status' IN ('succeeded','rejected','needs_customer_action','failed')
    AND length(payload->>'message') BETWEEN 1 AND 3500
  ),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','processing','delivered','dead_letter','blocked')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 8 CHECK (max_attempts BETWEEN 1 AND 20 AND attempts <= max_attempts),
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_generation BIGINT NOT NULL DEFAULT 0 CHECK (lease_generation >= 0),
  locked_by TEXT,
  locked_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z0-9_]{1,64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT product_engine_result_notifications_source_kind_uq
    UNIQUE (source_dispatch_outbox_id, notification_kind),
  CONSTRAINT product_engine_result_notifications_dispatch_scope_fk
    FOREIGN KEY (source_dispatch_outbox_id, bot_id, project_id, client_id, telegram_user_id)
    REFERENCES product_engine_conversation_outbox
      (id, bot_id, project_id, client_id, telegram_user_id)
    ON DELETE RESTRICT,
  CONSTRAINT product_engine_result_notifications_session_scope_fk
    FOREIGN KEY (session_id, bot_id, project_id, client_id, telegram_user_id)
    REFERENCES product_engine_conversation_sessions
      (id, bot_id, project_id, client_id, telegram_user_id)
    ON DELETE RESTRICT,
  CONSTRAINT product_engine_result_notifications_lock_consistency
    CHECK (
      (status = 'processing' AND locked_by IS NOT NULL AND locked_at IS NOT NULL)
      OR
      (status <> 'processing' AND locked_by IS NULL AND locked_at IS NULL)
    )
);

CREATE INDEX product_engine_result_notifications_pending_claim_idx
  ON product_engine_result_notifications(available_at, id)
  WHERE status = 'pending';

CREATE INDEX product_engine_result_notifications_expired_lease_idx
  ON product_engine_result_notifications(locked_at, id)
  WHERE status = 'processing';

CREATE INDEX product_engine_result_notifications_tenant_recent_idx
  ON product_engine_result_notifications(client_id, project_id, created_at DESC);

INSERT INTO schema_migrations(version, description)
VALUES (
  '20261123_product_engine_result_notifications',
  'Add tenant-scoped result notification outbox with independent retry and lease fencing'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
