-- Preserve the originating Telegram bot on project-scoped product-engine records.
-- NULL remains valid for project-level workflows that run before a bot is provisioned.
BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS telegram_bots_id_project_client_uq
  ON telegram_bots(id, project_id, client_id);

ALTER TABLE product_engine_records
  ADD COLUMN IF NOT EXISTS bot_id BIGINT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'product_engine_records_bot_project_client_fk'
      AND conrelid = 'product_engine_records'::regclass
  ) THEN
    ALTER TABLE product_engine_records
      ADD CONSTRAINT product_engine_records_bot_project_client_fk
      FOREIGN KEY (bot_id, project_id, client_id)
      REFERENCES telegram_bots(id, project_id, client_id)
      ON DELETE RESTRICT;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS product_engine_records_bot_recent_idx
  ON product_engine_records(bot_id, created_at DESC, id DESC)
  WHERE bot_id IS NOT NULL;

INSERT INTO schema_migrations(version, description)
VALUES (
  '20261127_product_engine_record_bot_binding',
  'Track optional originating Telegram bot on project-scoped product-engine records'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
