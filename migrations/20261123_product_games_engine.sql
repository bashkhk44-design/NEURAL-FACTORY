-- Tenant-scoped persistence for the BOSS games and quizzes engine.
-- Additive only. Do not apply to Neon until separately approved.
BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS client_projects_id_client_id_uq
  ON client_projects(id, client_id);

CREATE TABLE IF NOT EXISTS product_games (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  rules_version INTEGER NOT NULL CHECK (rules_version > 0),
  rules JSONB NOT NULL CHECK (jsonb_typeof(rules) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (id, project_id, client_id),
  FOREIGN KEY (project_id, client_id) REFERENCES client_projects(id, client_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS product_games_project_status_idx ON product_games(project_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS product_game_sessions (
  id BIGSERIAL PRIMARY KEY,
  game_id BIGINT NOT NULL,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  player_telegram_user_id BIGINT NOT NULL,
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  rules_version INTEGER NOT NULL CHECK (rules_version > 0),
  question_count INTEGER NOT NULL CHECK (question_count BETWEEN 1 AND 50),
  rules_snapshot JSONB NOT NULL CHECK (jsonb_typeof(rules_snapshot) = 'object'),
  score INTEGER NOT NULL DEFAULT 0 CHECK (score >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  UNIQUE (game_id, player_telegram_user_id, idempotency_key),
  UNIQUE (id, project_id, client_id, player_telegram_user_id),
  FOREIGN KEY (game_id, project_id, client_id) REFERENCES product_games(id, project_id, client_id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, client_id) REFERENCES client_projects(id, client_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS product_game_sessions_leaderboard_idx
  ON product_game_sessions(project_id, client_id, status, score DESC);

CREATE TABLE IF NOT EXISTS product_game_answers (
  id BIGSERIAL PRIMARY KEY,
  session_id BIGINT NOT NULL REFERENCES product_game_sessions(id) ON DELETE CASCADE,
  question_id TEXT NOT NULL CHECK (length(question_id) BETWEEN 1 AND 64),
  submitted_answer TEXT NOT NULL CHECK (length(submitted_answer) BETWEEN 1 AND 1000),
  is_correct BOOLEAN NOT NULL,
  points INTEGER NOT NULL CHECK (points IN (0, 1)),
  answered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (session_id, question_id)
);

CREATE INDEX IF NOT EXISTS product_game_answers_session_idx ON product_game_answers(session_id, answered_at);

COMMIT;
