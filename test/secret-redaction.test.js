'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { redactSensitiveData, redactString, containsCredentialLikeContent } = require('../lib/secret-redaction');

test('redacts common provider credentials, bearer tokens, JWTs and private keys', () => {
  const input = [
    'api_key=sk_live_12345678901234567890',
    'Authorization: Bearer abc.def.ghi',
    'token eyJabcdefghijk.abcdefghijk.abcdefghijk',
    '-----BEGIN PRIVATE KEY-----\nsecret-material\n-----END PRIVATE KEY-----',
    '-----BEGIN ENCRYPTED PRIVATE KEY-----\nencrypted-secret-material\n-----END ENCRYPTED PRIVATE KEY-----'
  ].join(' ');
  const result = redactString(input);
  assert.equal(result.redacted, true);
  assert.doesNotMatch(result.value, /sk_live_|Bearer abc|eyJabcdefghijk|secret-material|encrypted-secret-material/);
});

test('redacts environment-variable credential assignments with service prefixes', () => {
  const input = [
    'OPENAI_API_KEY=plain-openai-secret',
    'AWS_SECRET_ACCESS_KEY=plain-aws-secret',
    'AWS_SESSION_TOKEN=plain-aws-session',
    'TELEGRAM_BOT_TOKEN=123456:plain-telegram-token',
    'MY_SERVICE_PASSWORD="plain-password-secret"',
    'GOOGLE_APPLICATION_CREDENTIALS=/run/secrets/service-account.json'
  ].join(' ');
  const result = redactString(input);
  assert.equal(result.redacted, true);
  assert.doesNotMatch(result.value, /plain-openai-secret|plain-aws-secret|plain-aws-session|plain-telegram-token|plain-password-secret|service-account.json/);
  assert.match(result.value, /OPENAI_API_KEY=\[REDACTED\]/);
  assert.match(result.value, /AWS_SECRET_ACCESS_KEY=\[REDACTED\]/);
  assert.match(result.value, /TELEGRAM_BOT_TOKEN=\[REDACTED\]/);
});

test('redacts secret-like object properties recursively', () => {
  const result = redactSensitiveData({
    description: 'A normal store description',
    credentials: { password: 'do-not-store', nested: 'api_key=sk_test_12345678901234567890' },
    providerCredentials: 'raw-provider-credential-material',
    profile: { password: 'nested-profile-password' },
    history: [{ content: 'Use token abc' }]
  });
  assert.equal(result.redacted, true);
  assert.equal(result.value.credentials, '[REDACTED]');
  assert.equal(result.value.providerCredentials, '[REDACTED]');
  assert.equal(result.value.profile.password, '[REDACTED]');
  assert.equal(result.value.description, 'A normal store description');
});

test('redacts Luhn-valid card-like values but preserves ordinary numeric references', () => {
  const result = redactString('Card 4111 1111 1111 1111; order 1234567890123');
  assert.match(result.value, /\[REDACTED_CARD\]/);
  assert.match(result.value, /1234567890123/);
  const ordinaryReference = redactString('Order reference 1234567890123');
  assert.equal(ordinaryReference.redacted, false);
  assert.equal(ordinaryReference.value, 'Order reference 1234567890123');
  const serviceIdentifier = redactString('setup-7992739871320006');
  assert.equal(serviceIdentifier.redacted, false);
  assert.equal(serviceIdentifier.value, 'setup-7992739871320006');
});

test('redacts database URL and connection-string environment assignments', () => {
  const input = [
    'DATABASE_URL=postgres://factory:plain-db-password@db.example/neondb',
    'POSTGRES_CONNECTION_STRING="postgresql://app:plain-postgres-password@db.example/app"',
    'REDIS_URL=rediss://cache-user:plain-redis-password@cache.example:6379/0',
    'PGPASSWORD=plain-pg-password',
    'MYSQL_PWD=plain-mysql-password'
  ].join(' ');
  const result = redactString(input);
  assert.equal(result.redacted, true);
  assert.doesNotMatch(result.value, /plain-db-password|plain-postgres-password|plain-redis-password|plain-pg-password|plain-mysql-password/);
  assert.match(result.value, /DATABASE_URL=\[REDACTED\]/);
  assert.match(result.value, /POSTGRES_CONNECTION_STRING=\[REDACTED\]/);
  assert.match(result.value, /REDIS_URL=\[REDACTED\]/);
});

test('redacts authenticated database connection URIs embedded in ordinary text', () => {
  const result = redactString('Connect with postgres://factory:plain-uri-password@db.example/neondb when ready');
  assert.equal(result.redacted, true);
  assert.doesNotMatch(result.value, /plain-uri-password/);
  assert.match(result.value, /\[REDACTED_CONNECTION_STRING\]/);
});

test('redacts raw Telegram bot tokens even without a key or assignment', () => {
  const rawToken = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
  const result = redactString('Customer pasted this value: ' + rawToken + ' into the chat.');
  assert.equal(result.redacted, true);
  assert.doesNotMatch(result.value, /123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi/);
  assert.match(result.value, /\[REDACTED_TELEGRAM_BOT_TOKEN\]/);
});

test('preserves ordinary numeric references and short colon-delimited identifiers', () => {
  for (const value of ['Order 123456789:ABC', 'Ticket 1234567890123', 'Time 12:30']) {
    const result = redactString(value);
    assert.equal(result.redacted, false);
    assert.equal(result.value, value);
  }
});


test('preserves descriptive ownership fields while redacting exact credential field names', () => {
  const result = redactSensitiveData({
    orchestration: {
      secretsOwner: 'platform-security-team',
      secretDescription: 'Credentials are managed by the deployment owner',
      credentialPolicy: 'Rotate credentials every 90 days',
      apiKey: 'plain-api-key-value',
      accessToken: 'plain-access-token-value',
      clientSecret: 'plain-client-secret-value',
      credentials: { username: 'service-user', password: 'plain-password-value' }
    }
  });

  assert.equal(result.redacted, true);
  assert.equal(result.value.orchestration.secretsOwner, 'platform-security-team');
  assert.equal(result.value.orchestration.secretDescription, 'Credentials are managed by the deployment owner');
  assert.equal(result.value.orchestration.credentialPolicy, 'Rotate credentials every 90 days');
  assert.equal(result.value.orchestration.apiKey, '[REDACTED]');
  assert.equal(result.value.orchestration.accessToken, '[REDACTED]');
  assert.equal(result.value.orchestration.clientSecret, '[REDACTED]');
  assert.equal(result.value.orchestration.credentials, '[REDACTED]');
});

test('redacts plural credential property names recursively', () => {
  const result = redactSensitiveData({
    apiKeys: ['plain-api-key-value'],
    accessTokens: ['plain-access-token-value'],
    passwords: ['plain-password-value'],
    secrets: ['plain-secret-value'],
    nested: {
      providerApiKeys: ['plain-provider-key-value'],
      sessionTokens: ['plain-session-token-value']
    },
    secretsOwner: 'platform-security-team',
    secretDescription: 'Credentials are managed by the deployment owner',
    credentialPolicy: 'Rotate credentials every 90 days'
  });

  assert.equal(result.redacted, true);
  assert.equal(result.value.apiKeys, '[REDACTED]');
  assert.equal(result.value.accessTokens, '[REDACTED]');
  assert.equal(result.value.passwords, '[REDACTED]');
  assert.equal(result.value.secrets, '[REDACTED]');
  assert.equal(result.value.nested.providerApiKeys, '[REDACTED]');
  assert.equal(result.value.nested.sessionTokens, '[REDACTED]');
  assert.equal(result.value.secretsOwner, 'platform-security-team');
  assert.equal(result.value.secretDescription, 'Credentials are managed by the deployment owner');
  assert.equal(result.value.credentialPolicy, 'Rotate credentials every 90 days');
});


test('redacts complete quoted secret values containing escaped quotes and backslashes', () => {
  const jsonLike = String.raw`{"api_key":"plain\"quoted-secret\\tail","access_token":"another\"quoted-token\\tail"}`;
  const envLike = String.raw`OPENAI_API_KEY="env\"quoted-secret\\tail"`;
  for (const input of [jsonLike, envLike]) {
    const result = redactString(input);
    assert.equal(result.redacted, true);
    assert.doesNotMatch(result.value, /plain|quoted-secret|another|quoted-token|env/);
    assert.match(result.value, /\[REDACTED/);
  }
});

test('generated-file detector ignores ordinary pagination token variables but rejects credential formats', () => {
  assert.equal(containsCredentialLikeContent('const token = "page-2"; module.exports = token;'), false);
  assert.equal(containsCredentialLikeContent('const token = "eyJabcdefghijk.abcdefghijk.abcdefghijk";'), true);
  assert.equal(containsCredentialLikeContent('const api_key = "plain-secret-value";'), true);
  assert.equal(containsCredentialLikeContent('const connection = "postgres://app:secret@db.example/app";'), true);
});
