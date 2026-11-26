'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const workflow = fs.readFileSync(
  path.join(__dirname, '..', '.github', 'workflows', 'neon-staging-bootstrap.yml'),
  'utf8'
);

test('staging bootstrap is manual and requires an exact target confirmation', () => {
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /confirm_target:/);
  assert.match(workflow, /BOSS-BOT-STAGING\/production\/neondb/);
  assert.match(workflow, /inputs\.confirm_target == 'BOSS-BOT-STAGING\/production\/neondb'/);
});

test('staging bootstrap verifies owner and least-privilege application roles before migrations', () => {
  assert.match(workflow, /neondb_owner/);
  assert.match(workflow, /boss_staging_app/);
  assert.match(workflow, /npm run db:migrate/);
  assert.match(workflow, /REVOKE CREATE ON SCHEMA public FROM boss_staging_app/);
  assert.match(workflow, /Verify migration idempotency/);
  assert.doesNotMatch(workflow, /npm run db:bootstrap/);
});
