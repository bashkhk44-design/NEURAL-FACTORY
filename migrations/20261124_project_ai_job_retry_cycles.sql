BEGIN;

DO $$
BEGIN
  IF to_regclass('public.project_ai_jobs') IS NOT NULL THEN
    ALTER TABLE public.project_ai_jobs
      ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS error TEXT,
      ADD COLUMN IF NOT EXISTS retry_cycle INTEGER NOT NULL DEFAULT 1;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'project_ai_jobs_retry_cycle_positive'
        AND conrelid = 'public.project_ai_jobs'::regclass
    ) THEN
      ALTER TABLE public.project_ai_jobs
        ADD CONSTRAINT project_ai_jobs_retry_cycle_positive CHECK (retry_cycle >= 1);
    END IF;
  END IF;

  IF to_regclass('public.project_ai_job_attempts') IS NOT NULL THEN
    ALTER TABLE public.project_ai_job_attempts
      ADD COLUMN IF NOT EXISTS retry_cycle INTEGER NOT NULL DEFAULT 1;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'project_ai_job_attempts_retry_cycle_positive'
        AND conrelid = 'public.project_ai_job_attempts'::regclass
    ) THEN
      ALTER TABLE public.project_ai_job_attempts
        ADD CONSTRAINT project_ai_job_attempts_retry_cycle_positive CHECK (retry_cycle >= 1);
    END IF;
    EXECUTE 'CREATE INDEX IF NOT EXISTS project_ai_job_attempts_cycle_idx ON public.project_ai_job_attempts(job_id, retry_cycle, attempt_no DESC)';
  END IF;
END
$$;

COMMIT;
