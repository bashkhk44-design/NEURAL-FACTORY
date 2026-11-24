-- Durable, tenant-scoped Telegram conversation sessions and transactional action outbox.
-- Additive only. Apply through the checksum-verified migration runner.
BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS telegram_bots_id_project_client_uq
  ON telegram_bots(id, project_id, client_id);

CREATE TABLE IF NOT EXISTS product_engine_conversation_sessions (
  id BIGSERIAL PRIMARY KEY,
  bot_id BIGINT NOT NULL,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  telegram_user_id BIGINT NOT NULL CHECK (telegram_user_id > 0),
  flow_key TEXT NOT NULL CHECK (flow_key ~ '^[a-z][a-z0-9_.-]{1,95}$'),
  step_key TEXT NOT NULL CHECK (step_key ~ '^[a-z][a-z0-9_.-]{1,95}$'),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','completed','cancelled','expired')),
  state JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(state) = 'object'),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (id, bot_id, project_id, client_id, telegram_user_id),
  FOREIGN KEY (bot_id, project_id, client_id)
    REFERENCES telegram_bots(id, project_id, client_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS product_engine_sessions_active_scope_uq
  ON product_engine_conversation_sessions(bot_id, project_id, client_id, telegram_user_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS product_engine_sessions_expiry_idx
  ON product_engine_conversation_sessions(expires_at)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS product_engine_sessions_project_recent_idx
  ON product_engine_conversation_sessions(project_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS product_engine_update_receipts (
  id BIGSERIAL PRIMARY KEY,
  bot_id BIGINT NOT NULL,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  telegram_user_id BIGINT NOT NULL CHECK (telegram_user_id > 0),
  update_id BIGINT NOT NULL CHECK (update_id >= 0),
  payload_sha256 TEXT NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}$'),
  session_id BIGINT,
  state TEXT NOT NULL DEFAULT 'accepted'
    CHECK (state IN ('accepted','processed','rejected')),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  UNIQUE (bot_id, update_id),
  FOREIGN KEY (bot_id, project_id, client_id)
    REFERENCES telegram_bots(id, project_id, client_id) ON DELETE CASCADE,
  FOREIGN KEY (session_id, bot_id, project_id, client_id, telegram_user_id)
    REFERENCES product_engine_conversation_sessions
      (id, bot_id, project_id, client_id, telegram_user_id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS product_engine_update_receipts_user_recent_idx
  ON product_engine_update_receipts(bot_id, telegram_user_id, received_at DESC);

CREATE TABLE IF NOT EXISTS product_engine_conversation_outbox (
  id BIGSERIAL PRIMARY KEY,
  session_id BIGINT NOT NULL,
  bot_id BIGINT NOT NULL,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  telegram_user_id BIGINT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type ~ '^[a-z][a-z0-9_.-]{1,95}$'),
  dedupe_key TEXT NOT NULL CHECK (dedupe_key ~ '^[A-Za-z0-9:_-]{8,160}$'),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(payload) = 'object'),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','processing','delivered','dead_letter','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_by TEXT,
  locked_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (dedupe_key),
  FOREIGN KEY (session_id, bot_id, project_id, client_id, telegram_user_id)
    REFERENCES product_engine_conversation_sessions
      (id, bot_id, project_id, client_id, telegram_user_id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS product_engine_conversation_outbox_claim_idx
  ON product_engine_conversation_outbox(status, available_at, id)
  WHERE status IN ('pending','processing');

INSERT INTO schema_migrations(version, description)
VALUES (
  '20261123_product_engine_conversation_sessions',
  'Add tenant-scoped versioned Telegram sessions, idempotent update receipts and transactional action outbox'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
