-- Protect versioned product/capability contracts after approval.
-- Additive only. This migration is not applied automatically by this change.
BEGIN;

CREATE OR REPLACE FUNCTION boss_guard_product_definition_version()
RETURNS trigger AS $product_definition_fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Versioned product definitions cannot be deleted';
  END IF;
  IF ROW(NEW.product_key, NEW.version, NEW.display_name, NEW.description)
     IS DISTINCT FROM
     ROW(OLD.product_key, OLD.version, OLD.display_name, OLD.description) THEN
    RAISE EXCEPTION 'Versioned product definition content is immutable; create a new version';
  END IF;
  RETURN NEW;
END;
$product_definition_fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS product_catalog_version_immutable ON product_catalog;
CREATE TRIGGER product_catalog_version_immutable
  BEFORE UPDATE OR DELETE ON product_catalog
  FOR EACH ROW EXECUTE FUNCTION boss_guard_product_definition_version();

CREATE OR REPLACE FUNCTION boss_guard_capability_definition_version()
RETURNS trigger AS $capability_definition_fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Versioned capability definitions cannot be deleted';
  END IF;
  IF ROW(
       NEW.capability_key, NEW.version, NEW.display_name, NEW.description,
       NEW.config_schema, NEW.acceptance_contract
     ) IS DISTINCT FROM ROW(
       OLD.capability_key, OLD.version, OLD.display_name, OLD.description,
       OLD.config_schema, OLD.acceptance_contract
     ) THEN
    RAISE EXCEPTION 'Versioned capability definition content is immutable; create a new version';
  END IF;
  RETURN NEW;
END;
$capability_definition_fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS capability_definitions_version_immutable ON capability_definitions;
CREATE TRIGGER capability_definitions_version_immutable
  BEFORE UPDATE OR DELETE ON capability_definitions
  FOR EACH ROW EXECUTE FUNCTION boss_guard_capability_definition_version();

CREATE OR REPLACE FUNCTION boss_guard_approved_product_capability_mapping()
RETURNS trigger AS $product_capability_fn$
DECLARE
  target_product_key TEXT;
  target_product_version INTEGER;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    RAISE EXCEPTION 'Versioned product capability mappings cannot be updated or deleted; create a new product version';
  END IF;

  target_product_key := NEW.product_key;
  target_product_version := NEW.product_version;

  -- Serialize new mapping insertion with profile creation and approval, both of
  -- which take a shared lock on the referenced product catalog row.
  PERFORM catalog.product_key
  FROM product_catalog catalog
  WHERE catalog.product_key = target_product_key
    AND catalog.version = target_product_version
  FOR UPDATE;

  IF EXISTS (
    SELECT 1
    FROM project_capability_profiles profile
    WHERE profile.product_key = target_product_key
      AND profile.product_version = target_product_version
      AND profile.status = 'approved'
  ) THEN
    RAISE EXCEPTION 'Product capability mappings are immutable after a profile is approved; create a new product version';
  END IF;

  RETURN NEW;
END;
$product_capability_fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS product_capabilities_approved_immutable ON product_capabilities;
CREATE TRIGGER product_capabilities_approved_immutable
  BEFORE INSERT OR UPDATE OR DELETE ON product_capabilities
  FOR EACH ROW EXECUTE FUNCTION boss_guard_approved_product_capability_mapping();

CREATE OR REPLACE FUNCTION boss_guard_approved_capability_dependencies()
RETURNS trigger AS $capability_dependency_fn$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    RAISE EXCEPTION 'Versioned capability dependencies cannot be updated or deleted; create a new capability version';
  END IF;

  -- Serialize dependency insertion with addCapability and profile approval,
  -- which hold a shared lock on the source capability definition.
  PERFORM cd.capability_key
  FROM capability_definitions cd
  WHERE cd.capability_key = NEW.capability_key
    AND cd.version = NEW.capability_version
  FOR UPDATE;

  IF EXISTS (
    SELECT 1
    FROM project_capability_items item
    WHERE item.capability_key = NEW.capability_key
      AND item.capability_version = NEW.capability_version
  ) THEN
    RAISE EXCEPTION 'Capability dependencies cannot change after a project profile selects this capability version';
  END IF;

  RETURN NEW;
END;
$capability_dependency_fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS capability_dependencies_approved_immutable ON capability_dependencies;
CREATE TRIGGER capability_dependencies_approved_immutable
  BEFORE INSERT OR UPDATE OR DELETE ON capability_dependencies
  FOR EACH ROW EXECUTE FUNCTION boss_guard_approved_capability_dependencies();

INSERT INTO schema_migrations(version, description)
VALUES (
  '20261126_immutable_registry_definitions',
  'Prevent versioned product and capability contract drift after approval'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
