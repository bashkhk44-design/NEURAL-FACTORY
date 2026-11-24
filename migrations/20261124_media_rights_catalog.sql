-- Tenant-scoped media catalog with explicit owner-attested rights and territory limits.
BEGIN;

CREATE TABLE IF NOT EXISTS media_sources (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  source_code TEXT NOT NULL CHECK (source_code ~ '^[A-Za-z0-9_-]{1,100}$'),
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 160),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','suspended')),
  rights_basis TEXT NOT NULL CHECK (rights_basis IN ('owned','licensed','customer_authorized')),
  rights_reference TEXT NOT NULL CHECK (length(btrim(rights_reference)) BETWEEN 1 AND 240),
  allowed_territories TEXT[] NOT NULL CHECK (cardinality(allowed_territories) BETWEEN 1 AND 250),
  valid_from TIMESTAMPTZ,
  valid_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT media_sources_project_code_uq UNIQUE (project_id, source_code),
  CONSTRAINT media_sources_id_owner_uq UNIQUE (source_code, project_id, client_id),
  CONSTRAINT media_sources_validity_window CHECK (valid_until IS NULL OR valid_from IS NULL OR valid_until > valid_from),
  CONSTRAINT media_sources_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS media_assets (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  source_code TEXT NOT NULL,
  item_code TEXT NOT NULL CHECK (item_code ~ '^[A-Za-z0-9_-]{1,100}$'),
  title TEXT NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 180),
  kind TEXT NOT NULL CHECK (kind IN ('movie','series','music','book','other')),
  summary TEXT NOT NULL DEFAULT '' CHECK (length(summary) <= 1000),
  access_type TEXT NOT NULL DEFAULT 'free' CHECK (access_type IN ('free','paid')),
  access_url TEXT NOT NULL CHECK (access_url LIKE 'https://%'),
  expires_at TIMESTAMPTZ NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT media_assets_project_item_uq UNIQUE (project_id, item_code),
  CONSTRAINT media_assets_source_owner_fk
    FOREIGN KEY (source_code, project_id, client_id)
    REFERENCES media_sources(source_code, project_id, client_id) ON DELETE CASCADE,
  CONSTRAINT media_assets_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS media_sources_rights_lookup_idx
  ON media_sources(project_id, client_id, status);

CREATE INDEX IF NOT EXISTS media_assets_catalog_lookup_idx
  ON media_assets(project_id, client_id, is_active, title)
  WHERE is_active = TRUE;

COMMIT;
