'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getPostgresSslConfig,
  stripPostgresSslConnectionStringOptions
} = require('../postgres-ssl');

test('PostgreSQL TLS certificate verification is enabled by default', () => {
  assert.equal(getPostgresSslConfig({}), true);
});

test('PostgreSQL TLS certificate verification remains enabled when required', () => {
  assert.equal(getPostgresSslConfig({ DATABASE_SSL: 'require' }), true);
});

test('PostgreSQL TLS can be disabled only by explicit supported configuration', () => {
  assert.equal(getPostgresSslConfig({ DATABASE_SSL: 'disable' }), false);
});

test('unsupported PostgreSQL SSL modes are rejected', () => {
  for (const mode of ['', 'false', 'disabled', 'verify-full', 'prefer']) {
    assert.throws(
      () => getPostgresSslConfig({ DATABASE_SSL: mode }),
      /DATABASE_SSL must be either require or disable/
    );
  }
});

test('TLS URL options are removed so they cannot override the explicit SSL policy', () => {
  const url = stripPostgresSslConnectionStringOptions(
    'postgresql://user:secret@db.example/neondb?sslmode=require&sslrootcert=%2Ftmp%2Froot.crt&application_name=neural'
  );
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.has('sslmode'), false);
  assert.equal(parsed.searchParams.has('sslrootcert'), false);
  assert.equal(parsed.searchParams.get('application_name'), 'neural');
});

test('TLS URL option removal rejects non-PostgreSQL connection strings', () => {
  assert.throws(
    () => stripPostgresSslConnectionStringOptions('https://db.example/neondb'),
    /must use the postgres or postgresql protocol/
  );
});
