const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const bootstrapPath = path.join(__dirname, '..', 'migrations', '000_neural_factory_core_schema.sql');
const migrationPath = path.join(__dirname, '..', 'migrations', '001_foundation_database.sql');
const docsPath = path.join(__dirname, '..', 'docs', 'DATABASE_FOUNDATION_V1.md');

test('database foundation migration is additive and transactional', () => {
  const sql = fs.readFileSync(migrationPath, 'utf8');
  assert.match(sql, /^-- BOSS BOT MASTER database foundation v1/m);
  assert.match(sql, /BEGIN;/);
  assert.match(sql, /COMMIT;/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS client_id BIGINT/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS project_id BIGINT/);
  assert.match(sql, /ON DELETE RESTRICT/);
  assert.match(sql, /UNIQUE \(bot_id, update_id\)/);
  assert.match(sql, /telegram_bots_project_requires_client/);
  assert.match(sql, /platform_jobs_project_requires_client/);
  assert.match(sql, /ai_usage_project_requires_client/);
  assert.match(sql, /platform_audit_project_requires_client/);
  assert.doesNotMatch(sql, /\bDROP\s+(TABLE|COLUMN|SCHEMA)\b/i);
  assert.doesNotMatch(sql, /\bTRUNCATE\b/i);
  assert.doesNotMatch(sql, /\bDELETE\s+FROM\b/i);
});


test('core bootstrap precedes foundation and creates all foundation prerequisites', () => {
  const bootstrap = fs.readFileSync(bootstrapPath, 'utf8');
  const runner = fs.readFileSync(path.join(__dirname, '..', 'migrations', 'runner.js'), 'utf8');
  const approved = runner.indexOf("'000_neural_factory_core_schema.sql'");
  const foundation = runner.indexOf("'001_foundation_database.sql'");
  assert.ok(approved >= 0 && foundation > approved, 'core bootstrap must run before migration 001');
  for (const table of [
    'telegram_bots',
    'clients',
    'client_projects',
    'client_conversations',
    'project_specs',
    'project_events',
    'client_intake_sessions',
    'project_secrets',
    'project_ai_jobs',
    'project_ai_job_attempts',
    'project_build_approvals',
    'project_release_candidates',
    'project_release_approvals',
    'project_deployment_authorizations'
  ]) {
    assert.match(bootstrap, new RegExp('CREATE TABLE IF NOT EXISTS ' + table + '\\b', 'i'));
  }
  assert.match(bootstrap, /prevent_project_deployment_authorization_mutation/);
  assert.match(bootstrap, /prevent_project_release_artifact_mutation/);
  assert.match(bootstrap, /ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT ''/);
  assert.match(bootstrap, /CREATE UNIQUE INDEX IF NOT EXISTS clients_telegram_user_id_uq/);
  assert.match(bootstrap, /Core bootstrap blocked: clients contain rows without telegram_user_id/);
  assert.match(bootstrap, /Core bootstrap blocked: client_projects contain rows without client_id/);
  assert.match(bootstrap, /ALTER TABLE clients ALTER COLUMN telegram_user_id SET NOT NULL/);
  assert.match(bootstrap, /ALTER TABLE client_projects ALTER COLUMN client_id SET NOT NULL/);
  assert.match(bootstrap, /UPDATE project_ai_jobs[\s\S]*WHERE status = 'running' AND started_at IS NULL/);
  assert.doesNotMatch(bootstrap, /\bDROP\s+(TABLE|COLUMN|SCHEMA)\b/i);
  assert.doesNotMatch(bootstrap, /\bTRUNCATE\b/i);
  assert.doesNotMatch(bootstrap, /\bDELETE\s+FROM\b/i);
});

test('startup verification covers the active nine-engine schema inventory', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'db.js'), 'utf8');
  for (const table of [
    'product_engine_records',
    'product_engine_conversation_sessions',
    'product_engine_update_receipts',
    'product_engine_conversation_outbox',
    'product_engine_result_notifications',
    'product_catalog',
    'capability_definitions',
    'capability_dependencies',
    'product_capabilities',
    'project_capability_profiles',
    'project_capability_items',
    'store_products',
    'store_checkout_quotes',
    'store_stock_reservations',
    'store_customer_carts',
    'restaurant_menu_items',
    'restaurant_order_quotes',
    'booking_services',
    'booking_slots',
    'booking_reservations',
    'service_catalog',
    'service_work_items',
    'media_sources',
    'media_assets',
    'topup_offers',
    'topup_quotes',
    'topup_work_items',
    'manual_payment_intents'
  ]) {
    assert.match(source, new RegExp("'" + table + "'"));
  }
});

test('application schema initializers are verification-only and contain no DDL', () => {
  const files = [
    ['db.js', /async function initDatabase\(\) \{([\s\S]*?)\n\}/],
    ['project-db.js', /async function initProjectDatabase\(\) \{([\s\S]*?)\n\}/],
    ['project-ai-jobs.js', /async function initProjectAiJobsDatabase\(\) \{([\s\S]*?)\n\}/],
    ['project-approvals.js', /async function initProjectApprovalsDatabase\(\) \{([\s\S]*?)\n\}/],
    ['project-release.js', /async function initProjectReleaseDatabase\(\) \{([\s\S]*?)\n\}/]
  ];
  for (const [filename, pattern] of files) {
    const source = fs.readFileSync(path.join(__dirname, '..', filename), 'utf8');
    const match = source.match(pattern);
    assert.ok(match, filename + ' initializer must exist');
    assert.doesNotMatch(match[1], /\b(CREATE|ALTER|DROP)\s+(TABLE|INDEX|FUNCTION|TRIGGER|SCHEMA)\b/i,
      filename + ' must not execute DDL at runtime');
  }
});

test('database foundation documents that production migration is not auto-run', () => {
  const docs = fs.readFileSync(docsPath, 'utf8');
  assert.match(docs, /does not execute SQL/i);
  assert.match(docs, /No claim of 100-bot capacity/i);
  assert.match(docs, /disposable Neon branch/i);
});
