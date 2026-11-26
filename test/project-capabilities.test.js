'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createCapabilityProfile } = require('../project-capabilities');

test('capability profile creation rejects invalid identifiers before database access', async () => {
  await assert.rejects(
    createCapabilityProfile({
      projectId: 'not-an-id',
      specVersion: 1,
      productKey: 'store',
      productVersion: 1
    }),
    /identifiers are invalid/
  );
  await assert.rejects(
    createCapabilityProfile({
      projectId: 1,
      specVersion: 1,
      productKey: 'store',
      productVersion: 0
    }),
    /identifiers are invalid/
  );
});

test('capability registry migration is transactional and creates immutable approved snapshots', () => {
  const migrationPath = path.join(__dirname, '..', 'migrations',
    '20261124_product_capability_registry.sql');
  const sql = fs.readFileSync(migrationPath, 'utf8');
  assert.match(sql, /^\s*--[\s\S]*?BEGIN;/);
  assert.match(sql, /COMMIT;\s*$/);
  for (const table of [
    'product_catalog',
    'capability_definitions',
    'capability_dependencies',
    'product_capabilities',
    'project_capability_profiles',
    'project_capability_items'
  ]) assert.match(sql, new RegExp('CREATE TABLE IF NOT EXISTS ' + table));
  assert.match(sql, /Approved or rejected capability profiles are immutable/);
  assert.match(sql, /Capability items may only change while their profile is draft/);
  assert.match(sql, /20261124_product_capability_registry/);
});

test('capability approval rechecks live product and enabled capability status', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'project-capabilities.js'), 'utf8');
  assert.ok(source.includes('pc.status AS product_status'));
  assert.ok(source.includes("profile.product_status !== 'active'"));
  assert.ok(source.includes('cd.status AS capability_status'));
  assert.ok(source.includes("item.enabled && item.capability_status !== 'active'"));
  assert.ok(source.includes('FOR SHARE OF s, pc'));
  assert.ok(source.includes('FOR SHARE OF cd, pc'));
  assert.ok(source.includes('FOR SHARE OF pc, cd'));
  assert.ok(source.includes(`WHERE product_key = $1 AND product_version = $2 AND required = TRUE
     FOR SHARE`));
});

test('games product is deprecated without deleting its catalogue row or source files', () => {
  const migrationPath = path.join(__dirname, '..', 'migrations',
    '20261125_deprecate_games_product.sql');
  const sql = fs.readFileSync(migrationPath, 'utf8');
  assert.match(sql, /VALUES\s*\(\s*'games',[\s\S]*?'deprecated'\s*\)\s*ON CONFLICT \(product_key, version\) DO UPDATE\s*SET status = 'deprecated'/);
  assert.ok(!sql.toLowerCase().includes('delete from product_catalog'));
  assert.ok(sql.includes('20261125_deprecate_games_product'));
  assert.ok(sql.includes('ON CONFLICT (version) DO NOTHING'));
});

test('registry contract versions cannot drift after approval while lifecycle status remains mutable', () => {
  const migrationPath = path.join(__dirname, '..', 'migrations',
    '20261126_immutable_registry_definitions.sql');
  const sql = fs.readFileSync(migrationPath, 'utf8');
  assert.ok(sql.startsWith('-- Protect versioned product/capability contracts'));
  assert.ok(sql.includes('BEGIN;'));
  assert.ok(sql.trimEnd().endsWith('COMMIT;'));
  for (const fragment of [
    'NEW.config_schema, NEW.acceptance_contract',
    'Versioned capability definition content is immutable',
    'Versioned product definition content is immutable',
    'BEFORE UPDATE OR DELETE ON product_catalog',
    'BEFORE UPDATE OR DELETE ON capability_definitions',
    'BEFORE INSERT OR UPDATE OR DELETE ON product_capabilities',
    'BEFORE INSERT OR UPDATE OR DELETE ON capability_dependencies',
    'Versioned product capability mappings cannot be updated or deleted',
    'catalog.version = target_product_version',
    'FOR UPDATE',
    'Versioned capability dependencies cannot be updated or deleted',
    'item.capability_key = NEW.capability_key',
    'Capability dependencies cannot change after a project profile selects this capability version',
    '20261126_immutable_registry_definitions',
    'ROW(NEW.product_key, NEW.version, NEW.display_name, NEW.description)'
  ]) assert.ok(sql.includes(fragment), 'missing migration fragment: ' + fragment);
  // Status is intentionally excluded from immutable content comparisons.
  assert.equal(sql.includes('NEW.status, OLD.status'), false);
});
