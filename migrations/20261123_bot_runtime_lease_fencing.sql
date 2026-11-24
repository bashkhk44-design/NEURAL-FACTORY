-- Monotonic fencing token for each customer bot runtime lease.
BEGIN;

ALTER TABLE bot_runtime_status
  ADD COLUMN IF NOT EXISTS lease_generation BIGINT NOT NULL DEFAULT 0
  CHECK (lease_generation >= 0);

-- Existing rows retain generation 0 until the next transactional claim.
CREATE INDEX IF NOT EXISTS bot_runtime_status_lease_owner_idx
  ON bot_runtime_status(bot_id, worker_id, lease_generation);

COMMIT;
