'use strict';

const http = require('node:http');

const MAX_BODY_BYTES = 64 * 1024;
const PAYMENT_WEBHOOK_PATH = '/payments/webhooks';

function sendJson(response, status, body) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  });
  response.end(JSON.stringify(body));
}

async function readRawBody(request, maxBodyBytes) {
  const declaredLength = request.headers['content-length'];
  if (declaredLength !== undefined) {
    const value = String(declaredLength);
    if (!/^\\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
      return { error: 'invalid_content_length', status: 400 };
    }
    if (Number(value) > maxBodyBytes) {
      request.resume();
      return { error: 'payload_too_large', status: 413 };
    }
  }

  const chunks = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBodyBytes) {
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    if (!tooLarge) chunks.push(chunk);
  }
  if (tooLarge) return { error: 'payload_too_large', status: 413 };

  const bytes = Buffer.concat(chunks, total);
  const rawBody = bytes.toString('utf8');
  if (!Buffer.from(rawBody, 'utf8').equals(bytes)) {
    return { error: 'invalid_body_encoding', status: 400 };
  }
  return { rawBody };
}

function createPaymentWebhookServer({
  dispatchInternal,
  maxBodyBytes = MAX_BODY_BYTES,
  logger = console
} = {}) {
  if (typeof dispatchInternal !== 'function') {
    throw new TypeError('A guarded product-engine dispatchInternal function is required');
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1024 || maxBodyBytes > MAX_BODY_BYTES) {
    throw new RangeError('maxBodyBytes must be between 1024 bytes and 64 KiB');
  }

  const server = http.createServer(async (request, response) => {
    const pathname = String(request.url || '').split('?', 1)[0];
    if (pathname !== PAYMENT_WEBHOOK_PATH) {
      return sendJson(response, 404, { ok: false, error: 'not_found' });
    }
    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST');
      return sendJson(response, 405, { ok: false, error: 'method_not_allowed' });
    }
    const contentType = String(request.headers['content-type'] || '')
      .split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      request.resume();
      return sendJson(response, 415, { ok: false, error: 'unsupported_media_type' });
    }
    const contentEncoding = String(request.headers['content-encoding'] || 'identity')
      .trim().toLowerCase();
    if (contentEncoding !== 'identity') {
      request.resume();
      return sendJson(response, 415, { ok: false, error: 'unsupported_content_encoding' });
    }

    const body = await readRawBody(request, maxBodyBytes);
    if (body.error) return sendJson(response, body.status, { ok: false, error: body.error });
    if (!body.rawBody.trim()) {
      return sendJson(response, 400, { ok: false, error: 'empty_body' });
    }

    try {
      const result = await dispatchInternal({
        productKey: 'payments',
        action: 'process_webhook',
        payload: {
          rawBody: body.rawBody,
          headers: Object.freeze({ ...request.headers })
        }
      });
      return sendJson(response, 202, {
        ok: true,
        duplicate: result?.duplicate === true
      });
    } catch (error) {
      // Provider callbacks must be retried when verification or persistence
      // cannot be completed. Do not leak provider, database, or signature details.
      logger.warn('Payment webhook was not accepted; provider retry required');
      return sendJson(response, 503, { ok: false, error: 'webhook_not_accepted' });
    }
  });

  return server;
}

module.exports = {
  MAX_BODY_BYTES,
  PAYMENT_WEBHOOK_PATH,
  createPaymentWebhookServer
};
