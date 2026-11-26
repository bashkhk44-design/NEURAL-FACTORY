-- Core schema bootstrap for a genuinely fresh NEURAL-FACTORY database.
-- This migration creates the tables required by 001_foundation_database.sql
-- and moves project-domain DDL out of application startup.
-- Existing rows are preserved; all table creation is idempotent.
BEGIN;

-- This bootstrap is only valid for a genuinely empty application schema.
-- The migration ledger is created by the runner and is the sole allowed table.
DO $fresh_database_guard$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_tables
    WHERE schemaname = 'public'
      AND tablename <> 'schema_migrations'
  ) THEN
    RAISE EXCEPTION
      'Core bootstrap refused: public application tables already exist; use a reviewed legacy-upgrade path';
  END IF;
END;
$fresh_database_guard$;

CREATE TABLE IF NOT EXISTS telegram_bots (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  username TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  token_ciphertext TEXT,
  token_iv TEXT,
  token_auth_tag TEXT,
  token_fingerprint TEXT
);
ALTER TABLE telegram_bots
  ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS username TEXT,
  ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS token_ciphertext TEXT,
  ADD COLUMN IF NOT EXISTS token_iv TEXT,
  ADD COLUMN IF NOT EXISTS token_auth_tag TEXT,
  ADD COLUMN IF NOT EXISTS token_fingerprint TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS telegram_bots_token_fingerprint_idx
  ON telegram_bots(token_fingerprint) WHERE token_fingerprint IS NOT NULL;

CREATE TABLE IF NOT EXISTS clients (
  id BIGSERIAL PRIMARY KEY,
  telegram_user_id BIGINT NOT NULL UNIQUE,
  telegram_username TEXT,
  first_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS telegram_user_id BIGINT,
  ADD COLUMN IF NOT EXISTS telegram_username TEXT,
  ADD COLUMN IF NOT EXISTS first_name TEXT,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS client_projects (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  business_type TEXT,
  status TEXT NOT NULL DEFAULT 'collecting_requirements',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE client_projects
  ADD COLUMN IF NOT EXISTS client_id BIGINT,
  ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS business_type TEXT,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'collecting_requirements',
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS clients_telegram_user_id_uq
  ON clients(telegram_user_id);

DO $core_ownership$
BEGIN
  IF EXISTS (SELECT 1 FROM clients WHERE telegram_user_id IS NULL) THEN
    RAISE EXCEPTION 'Core bootstrap blocked: clients contain rows without telegram_user_id; reconcile ownership before migration';
  END IF;
  ALTER TABLE clients ALTER COLUMN telegram_user_id SET NOT NULL;

  IF EXISTS (SELECT 1 FROM client_projects WHERE client_id IS NULL) THEN
    RAISE EXCEPTION 'Core bootstrap blocked: client_projects contain rows without client_id; reconcile ownership before migration';
  END IF;
  ALTER TABLE client_projects ALTER COLUMN client_id SET NOT NULL;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'client_projects_client_id_fkey'
      AND conrelid = 'client_projects'::regclass
  ) THEN
    ALTER TABLE client_projects
      ADD CONSTRAINT client_projects_client_id_fkey
      FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE;
  END IF;
END;
$core_ownership$;

CREATE TABLE IF NOT EXISTS client_conversations (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('client','assistant','admin','system')),
  content TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS client_conversations_telegram_update_dedupe_idx
  ON client_conversations(project_id, role, (metadata->>'telegram_update_id'), content)
  WHERE metadata ? 'telegram_update_id';
CREATE INDEX IF NOT EXISTS client_conversations_project_idx
  ON client_conversations(project_id, created_at);

CREATE TABLE IF NOT EXISTS project_specs (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  spec JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at TIMESTAMPTZ,
  UNIQUE (project_id, version)
);

CREATE TABLE IF NOT EXISTS project_events (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS project_events_project_idx
  ON project_events(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS client_intake_sessions (
  telegram_user_id BIGINT PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
  step TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS client_projects_client_idx
  ON client_projects(client_id, created_at DESC);

CREATE TABLE IF NOT EXISTS project_secrets (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
  env_name TEXT NOT NULL,
  secret_ciphertext TEXT NOT NULL,
  secret_iv TEXT NOT NULL,
  secret_auth_tag TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (project_id, env_name),
  CHECK (env_name ~ '^[A-Z][A-Z0-9_]*$')
);
CREATE INDEX IF NOT EXISTS project_secrets_project_idx ON project_secrets(project_id);

CREATE TABLE IF NOT EXISTS project_ai_jobs (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
  spec_version INTEGER NOT NULL,
  job_type TEXT NOT NULL DEFAULT 'analysis',
  retry_cycle INTEGER NOT NULL DEFAULT 1 CHECK (retry_cycle >= 1),
  status TEXT NOT NULL DEFAULT 'queued',
  requested_by_admin TEXT NOT NULL,
  analysis JSONB,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (project_id, spec_version, job_type)
);
ALTER TABLE project_ai_jobs
  ADD COLUMN IF NOT EXISTS job_type TEXT NOT NULL DEFAULT 'analysis',
  ADD COLUMN IF NOT EXISTS retry_cycle INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS requested_by_admin TEXT,
  ADD COLUMN IF NOT EXISTS analysis JSONB,
  ADD COLUMN IF NOT EXISTS error TEXT,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE UNIQUE INDEX IF NOT EXISTS project_ai_jobs_project_spec_type_uq
  ON project_ai_jobs(project_id, spec_version, job_type);
UPDATE project_ai_jobs
SET started_at = created_at
WHERE status = 'running' AND started_at IS NULL;

CREATE TABLE IF NOT EXISTS project_ai_job_attempts (
  id BIGSERIAL PRIMARY KEY,
  job_id BIGINT NOT NULL REFERENCES project_ai_jobs(id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL,
  retry_cycle INTEGER NOT NULL DEFAULT 1 CHECK (retry_cycle >= 1),
  status TEXT NOT NULL DEFAULT 'running',
  result JSONB,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  UNIQUE (job_id, attempt_no)
);
ALTER TABLE project_ai_job_attempts
  ADD COLUMN IF NOT EXISTS retry_cycle INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS project_ai_job_attempts_job_idx
  ON project_ai_job_attempts(job_id, attempt_no DESC);
CREATE INDEX IF NOT EXISTS project_ai_job_attempts_cycle_idx
  ON project_ai_job_attempts(job_id, retry_cycle, attempt_no DESC);

CREATE TABLE IF NOT EXISTS project_build_approvals (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
  spec_version INTEGER NOT NULL,
  design_job_id BIGINT NOT NULL REFERENCES project_ai_jobs(id) ON DELETE CASCADE,
  construction_points JSONB NOT NULL DEFAULT '{}'::jsonb,
  construction_points_approved BOOLEAN NOT NULL DEFAULT FALSE,
  design_approved BOOLEAN NOT NULL DEFAULT FALSE,
  points_approved_by TEXT,
  design_approved_by TEXT,
  points_approved_at TIMESTAMPTZ,
  design_approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (project_id, spec_version, design_job_id)
);
CREATE INDEX IF NOT EXISTS project_build_approvals_project_idx
  ON project_build_approvals(project_id, spec_version);

CREATE TABLE IF NOT EXISTS project_release_candidates (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
  release_version INTEGER NOT NULL,
  spec_version INTEGER NOT NULL,
  design_job_id BIGINT NOT NULL REFERENCES project_ai_jobs(id),
  created_by TEXT NOT NULL,
  artifact JSONB NOT NULL,
  artifact_sha256 TEXT NOT NULL CHECK (artifact_sha256 ~ '^[a-f0-9]{64}$'),
  artifact_bytes INTEGER NOT NULL CHECK (artifact_bytes > 0),
  status TEXT NOT NULL CHECK (status IN ('awaiting_customer','awaiting_manager','approved','rejected')),
  customer_telegram_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (project_id, release_version)
);
CREATE TABLE IF NOT EXISTS project_release_approvals (
  id BIGSERIAL PRIMARY KEY,
  release_id BIGINT NOT NULL REFERENCES project_release_candidates(id) ON DELETE CASCADE,
  approver_role TEXT NOT NULL CHECK (approver_role IN ('customer','manager')),
  telegram_user_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved','rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (release_id, approver_role)
);
CREATE TABLE IF NOT EXISTS project_deployment_authorizations (
  id BIGSERIAL PRIMARY KEY,
  release_id BIGINT NOT NULL UNIQUE REFERENCES project_release_candidates(id) ON DELETE CASCADE,
  authorized_by TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('authorized')),
  authorization_sha256 TEXT NOT NULL CHECK (authorization_sha256 ~ '^[a-f0-9]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION prevent_project_deployment_authorization_mutation()
RETURNS trigger AS $deployment_auth$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'deployment authorizations are immutable';
END;
$deployment_auth$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS project_deployment_authorization_immutable
  ON project_deployment_authorizations;
CREATE TRIGGER project_deployment_authorization_immutable
  BEFORE UPDATE OR DELETE ON project_deployment_authorizations
  FOR EACH ROW EXECUTE FUNCTION prevent_project_deployment_authorization_mutation();

CREATE INDEX IF NOT EXISTS project_release_project_idx
  ON project_release_candidates(project_id, release_version DESC);
CREATE UNIQUE INDEX IF NOT EXISTS project_release_one_open_per_project_idx
  ON project_release_candidates(project_id)
  WHERE status IN ('awaiting_customer','awaiting_manager');

CREATE OR REPLACE FUNCTION prevent_project_release_artifact_mutation()
RETURNS trigger AS $release$
BEGIN
  IF NEW.project_id IS DISTINCT FROM OLD.project_id OR
     NEW.release_version IS DISTINCT FROM OLD.release_version OR
     NEW.spec_version IS DISTINCT FROM OLD.spec_version OR
     NEW.design_job_id IS DISTINCT FROM OLD.design_job_id OR
     NEW.artifact IS DISTINCT FROM OLD.artifact OR
     NEW.artifact_sha256 IS DISTINCT FROM OLD.artifact_sha256 OR
     NEW.artifact_bytes IS DISTINCT FROM OLD.artifact_bytes OR
     NEW.created_by IS DISTINCT FROM OLD.created_by OR
     NEW.customer_telegram_id IS DISTINCT FROM OLD.customer_telegram_id OR
     NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Release artifact fields are immutable';
  END IF;
  RETURN NEW;
END;
$release$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS project_release_artifact_immutable
  ON project_release_candidates;
CREATE TRIGGER project_release_artifact_immutable
  BEFORE UPDATE ON project_release_candidates
  FOR EACH ROW EXECUTE FUNCTION prevent_project_release_artifact_mutation();

COMMIT;
