'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createPaymentWebhookServer } = require('../payment-webhook-server');

async function withServer(options, run) {
  const server = createPaymentWebhookServer(options);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    await run(server.address().port);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function request(port, { method = 'POST', path = '/payments/webhooks', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path, headers
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        headers: response.headers
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('payment webhook ingress forwards the exact raw body and headers only through internal dispatch', async () => {
  const calls = [];
  await withServer({
    dispatchInternal: async input => {
      calls.push(input);
      return { duplicate: false };
    },
    logger: { warn() {} }
  }, async port => {
    const rawBody = '{"id":"evt_123","amount":1200}';
    const response = await request(port, {
      headers: {
        'content-type': 'application/json',
        'x-provider-signature': 'signed-value'
      },
      body: rawBody
    });
    assert.equal(response.status, 202);
    assert.deepEqual(response.body, { ok: true, duplicate: false });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].productKey, 'payments');
    assert.equal(calls[0].action, 'process_webhook');
    assert.equal(calls[0].payload.rawBody, rawBody);
    assert.equal(calls[0].payload.headers['x-provider-signature'], 'signed-value');
    assert.equal(Object.hasOwn(calls[0].payload, 'context'), false);
  });
});

test('payment webhook ingress reports an accepted duplicate without reinterpreting it', async () => {
  await withServer({
    dispatchInternal: async () => ({ duplicate: true }),
    logger: { warn() {} }
  }, async port => {
    const response = await request(port, {
      headers: { 'content-type': 'application/json' },
      body: '{"event":"duplicate"}'
    });
    assert.equal(response.status, 202);
    assert.deepEqual(response.body, { ok: true, duplicate: true });
  });
});

test('payment webhook ingress rejects wrong methods, paths, media types and compressed bodies', async () => {
  let calls = 0;
  await withServer({
    dispatchInternal: async () => { calls += 1; },
    logger: { warn() {} }
  }, async port => {
    assert.equal((await request(port, { method: 'GET' })).status, 405);
    assert.equal((await request(port, { path: '/payments/webhooks/other' })).status, 404);
    assert.equal((await request(port, {
      headers: { 'content-type': 'text/plain' }, body: 'x'
    })).status, 415);
    assert.equal((await request(port, {
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      body: '{}'
    })).status, 415);
    assert.equal(calls, 0);
  });
});

test('payment webhook ingress rejects empty and oversized bodies before internal dispatch', async () => {
  let calls = 0;
  await withServer({
    dispatchInternal: async () => { calls += 1; },
    maxBodyBytes: 1024,
    logger: { warn() {} }
  }, async port => {
    const empty = await request(port, {
      headers: { 'content-type': 'application/json' }, body: ''
    });
    assert.equal(empty.status, 400);
    const large = await request(port, {
      headers: { 'content-type': 'application/json' }, body: 'x'.repeat(1025)
    });
    assert.equal(large.status, 413);
    assert.equal(calls, 0);
  });
});

test('payment webhook ingress returns retryable 503 without leaking verifier or database errors', async () => {
  await withServer({
    dispatchInternal: async () => { throw new Error('signature secret and database internals'); },
    logger: { warn() {} }
  }, async port => {
    const response = await request(port, {
      headers: { 'content-type': 'application/json' }, body: '{"event":"bad"}'
    });
    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { ok: false, error: 'webhook_not_accepted' });
    assert.equal(JSON.stringify(response.body).includes('secret'), false);
  });
});
