'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const script = fs.readFileSync('scripts/termux-staging-worker.sh', 'utf8');
const template = fs.readFileSync('.env.worker.staging.example', 'utf8');
const guide = fs.readFileSync('docs/TERMUX_STAGING_WORKER.md', 'utf8');

test('Termux Staging worker is pinned to the verified isolated Staging Neon host and database', () => {
  assert.match(script, /EXPECTED_STAGING_HOST = 'ep-fragrant-cherry-bezpjtkr\.c-9\.us-east-2\.aws\.neon\.tech'/);
  assert.match(script, /EXPECTED_DATABASE = 'neondb'/);
  assert.match(script, /url\.hostname !== EXPECTED_STAGING_HOST/);
  assert.match(script, /decodeURIComponent\(url\.pathname\.slice\(1\)\) !== EXPECTED_DATABASE/);
});

test('Termux Staging worker refuses database fallback and requires explicit Staging targeting', () => {
  assert.match(script, /BOSS_DATABASE_TARGET !== 'staging'/);
  assert.match(script, /STAGING_DATABASE_URL/);
  assert.match(script, /DATABASE_URL and DATABASE_DIRECT_URL are forbidden/);
  assert.match(script, /export BOSS_DATABASE_TARGET=staging/);
  assert.match(script, /unset DATABASE_URL DATABASE_DIRECT_URL/);
});

test('Termux Staging worker requires TLS and Staging-only bot credentials', () => {
  assert.match(script, /DATABASE_SSL !== 'require'/);
  assert.match(script, /BOTS_ENCRYPTION_KEY/);
  assert.match(script, /PLATFORM_BOT_WEBHOOK_MODE !== 'enabled'/);
  assert.match(script, /TELEGRAM_BOT_TOKEN/);
  assert.match(script, /INTAKE_BOT_TOKEN/);
  assert.match(script, /env\.TELEGRAM_BOT_TOKEN === env\.INTAKE_BOT_TOKEN/);
});

test('Termux Staging worker performs a read-only schema preflight before starting', () => {
  assert.match(script, /SELECT current_database\(\)/);
  assert.match(script, /to_regclass\('public\.platform_jobs'\)/);
  assert.match(script, /to_regclass\('public\.platform_bot_inbound_updates'\)/);
  assert.match(script, /to_regclass\('public\.project_ai_job_attempts'\)/);
  assert.doesNotMatch(script, /\b(?:INSERT|UPDATE|DELETE|ALTER|CREATE|DROP)\s+TABLE\b/i);
});

test('Termux Staging worker requires explicit confirmation and starts only the existing worker', () => {
  assert.match(script, /RUN-STAGING-WORKER/);
  assert.match(script, /exec npm run worker/);
  assert.doesNotMatch(script, /npm run db:migrate|npm run start:platform-webhook|wrangler deploy/i);
});

test('Staging environment template uses only the explicit staging connection contract', () => {
  assert.match(template, /^BOSS_DATABASE_TARGET=staging$/m);
  assert.match(template, /^STAGING_DATABASE_URL=/m);
  assert.match(template, /^BOSS_STAGING_DATABASE_HOST=ep-fragrant-cherry-bezpjtkr\.c-9\.us-east-2\.aws\.neon\.tech$/m);
  assert.doesNotMatch(template, /^DATABASE_URL=/m);
  assert.doesNotMatch(template, /PRODUCTION_DATABASE_URL/i);
});

test('Termux Staging guide prohibits sharing secrets and explains the runtime limitation', () => {
  assert.match(guide, /لا ترسل رابط قاعدة البيانات أو مفاتيح التشفير أو رموز البوتات/);
  assert.match(guide, /لا يضبط Telegram webhooks/);
  assert.match(guide, /ليس ضمان تشغيل دائم للإنتاج/);
});
