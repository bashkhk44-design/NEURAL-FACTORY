BEGIN;

ALTER TABLE project_ai_jobs
  ADD COLUMN IF NOT EXISTS retry_cycle INTEGER NOT NULL DEFAULT 1
  CHECK (retry_cycle >= 1);

ALTER TABLE project_ai_job_attempts
  ADD COLUMN IF NOT EXISTS retry_cycle INTEGER NOT NULL DEFAULT 1
  CHECK (retry_cycle >= 1);

CREATE INDEX IF NOT EXISTS project_ai_job_attempts_cycle_idx
  ON project_ai_job_attempts(job_id, retry_cycle, attempt_no DESC);

COMMIT;
