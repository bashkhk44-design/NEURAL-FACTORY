BEGIN;

-- Per-project AI spend limits and atomic in-flight request reservations.
CREATE TABLE IF NOT EXISTS project_ai_budgets (
  project_id BIGINT PRIMARY KEY,
  client_id BIGINT NOT NULL,
  budget_usd NUMERIC(20,12) NOT NULL CHECK (budget_usd > 0),
  reserved_usd NUMERIC(20,12) NOT NULL DEFAULT 0 CHECK (reserved_usd >= 0),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT project_ai_budgets_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS project_ai_budget_reservations (
  id BIGSERIAL PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  reserved_cost NUMERIC(20,12) NOT NULL CHECK (reserved_cost >= 0),
  status TEXT NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved', 'settled', 'released')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT project_ai_budget_reservations_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS project_ai_budget_reservations_expiry_idx
  ON project_ai_budget_reservations(project_id, expires_at)
  WHERE status = 'reserved';

ALTER TABLE ai_usage
  ALTER COLUMN estimated_cost TYPE NUMERIC(20,12) USING estimated_cost::numeric(20,12),
  ADD COLUMN IF NOT EXISTS request_id TEXT,
  ADD COLUMN IF NOT EXISTS stage TEXT,
  ADD COLUMN IF NOT EXISTS cost_status TEXT NOT NULL DEFAULT 'legacy'
    CHECK (cost_status IN ('legacy', 'unknown', 'estimated', 'actual'));

CREATE UNIQUE INDEX IF NOT EXISTS ai_usage_request_id_uq
  ON ai_usage(request_id)
  WHERE request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS ai_usage_project_created_idx
  ON ai_usage(project_id, created_at DESC)
  WHERE project_id IS NOT NULL;

COMMIT;
