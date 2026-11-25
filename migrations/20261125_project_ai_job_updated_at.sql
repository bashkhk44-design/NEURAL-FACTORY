BEGIN;

DO $$
BEGIN
  IF to_regclass('public.project_ai_jobs') IS NOT NULL THEN
    ALTER TABLE public.project_ai_jobs
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
  END IF;
END
$$;

COMMIT;
