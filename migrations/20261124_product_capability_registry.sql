-- Versioned product and capability registry with immutable approved project snapshots.
-- Additive only. This migration does not enable runtime features or alter existing bots.
BEGIN;

-- Match the minimal project schema currently created by project-db.js.
CREATE TABLE IF NOT EXISTS clients (
  id BIGSERIAL PRIMARY KEY,
  telegram_user_id BIGINT NOT NULL UNIQUE,
  telegram_username TEXT,
  first_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS client_projects (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  business_type TEXT,
  status TEXT NOT NULL DEFAULT 'collecting_requirements',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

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

CREATE UNIQUE INDEX IF NOT EXISTS project_specs_project_version_uq
  ON project_specs(project_id, version);

CREATE TABLE IF NOT EXISTS project_events (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS project_events_project_idx
  ON project_events(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS product_catalog (
  product_key TEXT NOT NULL CHECK (product_key ~ '^[a-z][a-z0-9_]{1,63}$'),
  version INTEGER NOT NULL CHECK (version > 0),
  display_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','deprecated','retired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (product_key, version)
);

CREATE TABLE IF NOT EXISTS capability_definitions (
  capability_key TEXT NOT NULL CHECK (capability_key ~ '^[a-z][a-z0-9_]{1,63}$'),
  version INTEGER NOT NULL CHECK (version > 0),
  display_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  config_schema JSONB NOT NULL DEFAULT '{"type":"object"}'::jsonb
    CHECK (jsonb_typeof(config_schema) = 'object'),
  acceptance_contract JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(acceptance_contract) = 'object'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','deprecated','retired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (capability_key, version)
);

CREATE TABLE IF NOT EXISTS capability_dependencies (
  capability_key TEXT NOT NULL,
  capability_version INTEGER NOT NULL,
  depends_on_key TEXT NOT NULL,
  depends_on_version INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (capability_key, capability_version, depends_on_key, depends_on_version),
  CHECK (capability_key <> depends_on_key OR capability_version <> depends_on_version),
  FOREIGN KEY (capability_key, capability_version)
    REFERENCES capability_definitions(capability_key, version) ON DELETE RESTRICT,
  FOREIGN KEY (depends_on_key, depends_on_version)
    REFERENCES capability_definitions(capability_key, version) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS product_capabilities (
  product_key TEXT NOT NULL,
  product_version INTEGER NOT NULL,
  capability_key TEXT NOT NULL,
  capability_version INTEGER NOT NULL,
  required BOOLEAN NOT NULL DEFAULT FALSE,
  default_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (product_key, product_version, capability_key, capability_version),
  FOREIGN KEY (product_key, product_version)
    REFERENCES product_catalog(product_key, version) ON DELETE RESTRICT,
  FOREIGN KEY (capability_key, capability_version)
    REFERENCES capability_definitions(capability_key, version) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS project_capability_profiles (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  spec_version INTEGER NOT NULL,
  profile_version INTEGER NOT NULL CHECK (profile_version > 0),
  product_key TEXT NOT NULL,
  product_version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','rejected')),
  snapshot JSONB,
  snapshot_sha256 TEXT CHECK (
    snapshot_sha256 IS NULL OR
    (length(snapshot_sha256) = 64 AND snapshot_sha256 ~ '^[a-f0-9]+$')
  ),
  rejection_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at TIMESTAMPTZ,
  UNIQUE (project_id, spec_version, profile_version),
  UNIQUE (id, product_key, product_version),
  FOREIGN KEY (project_id, spec_version)
    REFERENCES project_specs(project_id, version) ON DELETE RESTRICT,
  FOREIGN KEY (product_key, product_version)
    REFERENCES product_catalog(product_key, version) ON DELETE RESTRICT,
  CHECK (
    (status = 'approved' AND snapshot IS NOT NULL AND snapshot_sha256 IS NOT NULL AND approved_at IS NOT NULL)
    OR status <> 'approved'
  )
);

CREATE TABLE IF NOT EXISTS project_capability_items (
  id BIGSERIAL PRIMARY KEY,
  profile_id BIGINT NOT NULL,
  product_key TEXT NOT NULL,
  product_version INTEGER NOT NULL,
  capability_key TEXT NOT NULL,
  capability_version INTEGER NOT NULL,
  configuration JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(configuration) = 'object'),
  configuration_sha256 TEXT NOT NULL CHECK (
    length(configuration_sha256) = 64 AND configuration_sha256 ~ '^[a-f0-9]+$'
  ),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (profile_id, capability_key),
  FOREIGN KEY (profile_id, product_key, product_version)
    REFERENCES project_capability_profiles(id, product_key, product_version) ON DELETE RESTRICT,
  FOREIGN KEY (product_key, product_version, capability_key, capability_version)
    REFERENCES product_capabilities(product_key, product_version, capability_key, capability_version)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS project_capability_profiles_project_idx
  ON project_capability_profiles(project_id, spec_version, profile_version DESC);
CREATE INDEX IF NOT EXISTS project_capability_profiles_status_idx
  ON project_capability_profiles(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS project_capability_items_capability_idx
  ON project_capability_items(capability_key, capability_version);
CREATE INDEX IF NOT EXISTS capability_dependencies_target_idx
  ON capability_dependencies(depends_on_key, depends_on_version);

CREATE OR REPLACE FUNCTION boss_prevent_approved_capability_profile_mutation()
RETURNS trigger AS $profile_fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('approved', 'rejected') THEN
      RAISE EXCEPTION 'Approved or rejected capability profiles are immutable';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.status IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'Approved or rejected capability profiles are immutable';
  END IF;
  RETURN NEW;
END;
$profile_fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS project_capability_profile_immutable
  ON project_capability_profiles;
CREATE TRIGGER project_capability_profile_immutable
  BEFORE UPDATE OR DELETE ON project_capability_profiles
  FOR EACH ROW EXECUTE FUNCTION boss_prevent_approved_capability_profile_mutation();

CREATE OR REPLACE FUNCTION boss_require_draft_capability_profile()
RETURNS trigger AS $items_fn$
DECLARE
  profile_status TEXT;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    SELECT status INTO profile_status
    FROM project_capability_profiles
    WHERE id = OLD.profile_id
    FOR KEY SHARE;
    IF profile_status IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION 'Capability items may only change while their profile is draft';
    END IF;
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    SELECT status INTO profile_status
    FROM project_capability_profiles
    WHERE id = NEW.profile_id
    FOR KEY SHARE;
    IF profile_status IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION 'Capability items may only change while their profile is draft';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$items_fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS project_capability_items_draft_only
  ON project_capability_items;
CREATE TRIGGER project_capability_items_draft_only
  BEFORE INSERT OR UPDATE OR DELETE ON project_capability_items
  FOR EACH ROW EXECUTE FUNCTION boss_require_draft_capability_profile();

INSERT INTO product_catalog(product_key, version, display_name, description)
VALUES
  ('media',1,'Media','بوتات محتوى مرخص أو مملوك للعميل'),
  ('topups',1,'Top-ups','بوتات شحن الألعاب والرصيد'),
  ('games',1,'Games','بوتات الألعاب والمسابقات'),
  ('store',1,'Store','بوتات المتاجر'),
  ('restaurant',1,'Restaurant','بوتات المطاعم'),
  ('booking',1,'Booking','بوتات الحجوزات'),
  ('services',1,'Services','بوتات الخدمات'),
  ('support',1,'Support','بوتات الدعم الفني'),
  ('payments',1,'Payments','تكاملات الدفع عبر مزودين معتمدين'),
  ('custom',1,'Custom','بوتات مخصصة')
ON CONFLICT (product_key, version) DO NOTHING;

INSERT INTO schema_migrations(version, description)
VALUES (
  '20261124_product_capability_registry',
  'Add versioned product and capability registry with immutable project capability snapshots'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
