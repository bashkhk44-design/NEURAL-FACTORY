'use strict';

const TLS_CONNECTION_STRING_OPTIONS = new Set([
  'ssl',
  'sslmode',
  'sslcert',
  'sslkey',
  'sslrootcert',
  'sslpassword'
]);

function getPostgresSslConfig(env = process.env) {
  if (env.DATABASE_SSL !== undefined && !['require', 'disable'].includes(env.DATABASE_SSL)) {
    throw new Error('DATABASE_SSL must be either require or disable');
  }
  return env.DATABASE_SSL === 'disable' ? false : true;
}

function stripPostgresSslConnectionStringOptions(connectionString) {
  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch (_) {
    throw new Error('DATABASE_URL must be a valid PostgreSQL connection URL');
  }

  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new Error('DATABASE_URL must use the postgres or postgresql protocol');
  }

  for (const key of [...parsed.searchParams.keys()]) {
    if (TLS_CONNECTION_STRING_OPTIONS.has(key.toLowerCase())) {
      parsed.searchParams.delete(key);
    }
  }

  return parsed.toString();
}

module.exports = {
  getPostgresSslConfig,
  stripPostgresSslConnectionStringOptions
};
