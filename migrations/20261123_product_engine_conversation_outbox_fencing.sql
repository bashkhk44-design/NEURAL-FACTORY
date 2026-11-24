-- Fence conversation outbox claims so expired workers cannot acknowledge newer deliveries.
-- Additive only. Apply through the checksum-verified migration runner.
BEGIN;

ALTER TABLE product_engine_conversation_outbox
  ADD COLUMN IF NOT EXISTS lease_generation BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_attempts INTEGER NOT NULL DEFAULT 8;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'product_engine_conversation_outbox_generation_nonnegative'
      AND conrelid = 'product_engine_conversation_outbox'::regclass
  ) THEN
    ALTER TABLE product_engine_conversation_outbox
      ADD CONSTRAINT product_engine_conversation_outbox_generation_nonnegative
      CHECK (lease_generation >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'product_engine_conversation_outbox_attempt_bounds'
      AND conrelid = 'product_engine_conversation_outbox'::regclass
  ) THEN
    ALTER TABLE product_engine_conversation_outbox
      ADD CONSTRAINT product_engine_conversation_outbox_attempt_bounds
      CHECK (max_attempts BETWEEN 1 AND 20 AND attempts <= max_attempts);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'product_engine_conversation_outbox_lock_consistency'
      AND conrelid = 'product_engine_conversation_outbox'::regclass
  ) THEN
    ALTER TABLE product_engine_conversation_outbox
      ADD CONSTRAINT product_engine_conversation_outbox_lock_consistency
      CHECK (
        (status = 'processing' AND locked_by IS NOT NULL AND locked_at IS NOT NULL)
        OR
        (status <> 'processing' AND locked_by IS NULL AND locked_at IS NULL)
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS product_engine_conversation_outbox_pending_claim_idx
  ON product_engine_conversation_outbox(available_at, id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS product_engine_conversation_outbox_expired_lease_idx
  ON product_engine_conversation_outbox(locked_at, id)
  WHERE status = 'processing';

COMMIT;
