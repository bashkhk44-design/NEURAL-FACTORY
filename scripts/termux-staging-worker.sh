#!/data/data/com.termux/files/usr/bin/bash
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

CONFIG_FILE=".env.worker.staging.local"
if [[ ! -f "$CONFIG_FILE" ]]; then
  echo "Missing $CONFIG_FILE."
  echo "Copy .env.worker.staging.example to that name and fill it locally."
  exit 1
fi

export DOTENV_CONFIG_PATH="$ROOT_DIR/$CONFIG_FILE"
# dotenv.config() does not read DOTENV_CONFIG_PATH by itself. Preload dotenv/config
# so both this script's Node checks and the worker launched by npm load this file.
export NODE_OPTIONS="${NODE_OPTIONS:+${NODE_OPTIONS} }--require dotenv/config"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is required. Install Node.js 22 or newer in Termux."
  exit 1
fi

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if (( NODE_MAJOR < 22 )); then
  echo "Node.js 22 or newer is required. Current version: $(node -v)"
  exit 1
fi

if [[ ! -f package-lock.json ]]; then
  echo "package-lock.json is missing; refusing a non-reproducible install."
  exit 1
fi

npm ci --ignore-scripts --no-audit --no-fund

node <<'NODE'
const env = process.env;
const EXPECTED_STAGING_HOST = 'ep-fragrant-cherry-bezpjtkr.c-9.us-east-2.aws.neon.tech';
const EXPECTED_DATABASE = 'neondb';

if (env.BOSS_DATABASE_TARGET !== 'staging') {
  throw new Error('BOSS_DATABASE_TARGET must be exactly staging.');
}
if (env.DATABASE_URL || env.DATABASE_DIRECT_URL) {
  throw new Error('DATABASE_URL and DATABASE_DIRECT_URL are forbidden; staging must use STAGING_DATABASE_URL only.');
}
if (typeof env.STAGING_DATABASE_URL !== 'string' || !env.STAGING_DATABASE_URL.trim()) {
  throw new Error('STAGING_DATABASE_URL is required.');
}
const url = new URL(env.STAGING_DATABASE_URL);
if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
  throw new Error('STAGING_DATABASE_URL must use PostgreSQL.');
}
if (url.hostname !== EXPECTED_STAGING_HOST ||
    env.BOSS_STAGING_DATABASE_HOST !== EXPECTED_STAGING_HOST) {
  throw new Error('Database host does not match the verified isolated Staging Neon endpoint.');
}
if (decodeURIComponent(url.pathname.slice(1)) !== EXPECTED_DATABASE ||
    env.BOSS_STAGING_DATABASE_NAME !== EXPECTED_DATABASE) {
  throw new Error('Database name must match the verified Staging database neondb.');
}
if (env.DATABASE_SSL !== 'require') {
  throw new Error('DATABASE_SSL must be require.');
}
if (!/^[0-9a-fA-F]{64}$/.test(env.BOTS_ENCRYPTION_KEY || '')) {
  throw new Error('BOTS_ENCRYPTION_KEY must be a 32-byte hexadecimal Staging key.');
}
if (!/^\d+$/.test(env.TELEGRAM_ADMIN_ID || '')) {
  throw new Error('TELEGRAM_ADMIN_ID must be numeric.');
}
if (env.PLATFORM_BOT_WEBHOOK_MODE !== 'enabled') {
  throw new Error('PLATFORM_BOT_WEBHOOK_MODE must be enabled for the Staging Master/Intake worker.');
}
for (const name of ['TELEGRAM_BOT_TOKEN', 'INTAKE_BOT_TOKEN']) {
  if (typeof env[name] !== 'string' || !env[name].trim()) {
    throw new Error(name + ' is required; use a dedicated Staging test bot token.');
  }
}
if (env.TELEGRAM_BOT_TOKEN === env.INTAKE_BOT_TOKEN) {
  throw new Error('Master and Intake Staging bots must use different tokens.');
}
NODE

echo
echo "WARNING: this worker can claim and process eligible jobs in the isolated Staging database."
echo "Use Staging-only Telegram bot tokens and the Staging-only encryption key."
echo "No migrations, deployments, webhook changes, or production database access are performed by this script."
echo
read -r -p "Type RUN-STAGING-WORKER to continue: " CONFIRM
if [[ "$CONFIRM" != "RUN-STAGING-WORKER" ]]; then
  echo "Cancelled. No worker was started."
  exit 1
fi

node <<'NODE'
const { Pool } = require('pg');
(async () => {
  const pool = new Pool({
    connectionString: process.env.STAGING_DATABASE_URL,
    ssl: true,
    max: 1,
    connectionTimeoutMillis: 10000
  });
  try {
    const result = await pool.query(`
      SELECT current_database() AS database_name,
        to_regclass('public.platform_jobs') IS NOT NULL AS has_platform_jobs,
        to_regclass('public.platform_bot_inbound_updates') IS NOT NULL AS has_platform_inbox,
        to_regclass('public.telegram_bots') IS NOT NULL AS has_telegram_bots,
        to_regclass('public.client_projects') IS NOT NULL AS has_client_projects,
        to_regclass('public.project_ai_jobs') IS NOT NULL AS has_project_ai_jobs,
        to_regclass('public.project_ai_job_attempts') IS NOT NULL AS has_project_ai_attempts
    `);
    const row = result.rows[0];
    if (row.database_name !== 'neondb') {
      throw new Error('Connected database name is not the verified Staging database.');
    }
    const missing = Object.entries(row)
      .filter(([key, value]) => key.startsWith('has_') && value !== true)
      .map(([key]) => key);
    if (missing.length) {
      throw new Error('Required Staging worker tables are missing: ' + missing.join(', '));
    }
    console.log('Read-only Staging database preflight passed; required tables exist.');
  } finally {
    await pool.end();
  }
})().catch(error => {
  console.error('Staging worker preflight failed:', error.message);
  process.exitCode = 1;
});
NODE

export BOSS_DATABASE_TARGET=staging
unset DATABASE_URL DATABASE_DIRECT_URL

echo "Starting the existing NEURAL-FACTORY worker against Staging only."
echo "Press Ctrl+C to stop it gracefully."
exec npm run worker
