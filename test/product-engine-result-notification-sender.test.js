'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTelegramResultNotificationSender } = require('../product-engine-result-notification-sender');

const scope = { botId: '3', projectId: '2', clientId: '1', telegramUserId: '90001' };
const notification = { resultId: 'r-1', status: 'succeeded', message: 'تم تنفيذ طلبك.' };

test('sender revalidates ownership, decrypts in memory and calls Telegram sendMessage without starting polling', async () => {
  const calls = [];
  class FakeBot {
    constructor(token) {
      calls.push({ type: 'construct', token });
      this.api = { sendMessage: async (chatId, message) => calls.push({ type: 'send', chatId, message }) };
      this.start = () => { throw new Error('polling must not start'); };
    }
  }
  const repository = {
    async resolveAuthorizedDeliveryTarget(input) {
      calls.push({ type: 'resolve', input });
      return {
        id: '3', project_id: '2', client_id: '1', telegram_user_id: '90001',
        transport_mode: 'webhook', token_ciphertext: 'ciphertext', token_iv: 'iv', token_auth_tag: 'tag'
      };
    }
  };
  const sender = createTelegramResultNotificationSender({
    repository,
    BotClass: FakeBot,
    decryptToken: async record => {
      calls.push({ type: 'decrypt', ciphertext: record.token_ciphertext });
      return 'plaintext-token';
    }
  });
  const result = await sender({ notification, scope });
  assert.deepEqual(result, { accepted: true });
  assert.deepEqual(calls.map(call => call.type), ['resolve', 'decrypt', 'construct', 'send']);
  assert.deepEqual(calls[0].input, scope);
  assert.equal(calls.at(-1).chatId, '90001');
  assert.equal(calls.at(-1).message, notification.message);
});

test('sender fails closed when ownership or release authorization no longer resolves', async () => {
  let decryptions = 0;
  const sender = createTelegramResultNotificationSender({
    repository: { async resolveAuthorizedDeliveryTarget() { return null; } },
    decryptToken: async () => { decryptions++; return 'token'; },
    BotClass: class {}
  });
  await assert.rejects(sender({ notification, scope }), error => error.code === 'NOTIFICATION_TARGET_BLOCKED');
  assert.equal(decryptions, 0);
});

test('sender never constructs a Telegram client when credential decryption fails', async () => {
  let constructions = 0;
  const sender = createTelegramResultNotificationSender({
    repository: {
      async resolveAuthorizedDeliveryTarget() {
        return { transport_mode: 'polling', token_ciphertext: 'ciphertext' };
      }
    },
    decryptToken: async () => { throw new Error('decrypt failed'); },
    BotClass: class { constructor() { constructions++; } }
  });
  await assert.rejects(sender({ notification, scope }), /decrypt failed/);
  assert.equal(constructions, 0);
});

test('sender classifies Telegram rate limits with retry_after without leaking provider text', async () => {
  const sender = createTelegramResultNotificationSender({
    repository: {
      async resolveAuthorizedDeliveryTarget() {
        return { transport_mode: 'webhook', token_ciphertext: 'ciphertext' };
      }
    },
    decryptToken: async () => 'token',
    BotClass: class {
      constructor() {
        this.api = { sendMessage: async () => {
          throw Object.assign(new Error('bot123:SECRET'), {
            error_code: 429, parameters: { retry_after: 37 }
          });
        } };
      }
    }
  });
  await assert.rejects(sender({ notification, scope }), error => {
    assert.equal(error.code, 'TELEGRAM_RATE_LIMIT');
    assert.equal(error.retryAfterSeconds, 37);
    assert.doesNotMatch(error.message, /SECRET|123:/);
    return true;
  });
});

test('sender blocks permanent Telegram recipient failures and invalid credentials', async () => {
  for (const [status, code] of [
    [403, 'NOTIFICATION_TARGET_BLOCKED'],
    [400, 'NOTIFICATION_TARGET_BLOCKED'],
    [401, 'NOTIFICATION_CREDENTIAL_INVALID']
  ]) {
    const sender = createTelegramResultNotificationSender({
      repository: {
        async resolveAuthorizedDeliveryTarget() {
          return { transport_mode: 'polling', token_ciphertext: 'ciphertext' };
        }
      },
      decryptToken: async () => 'token',
      BotClass: class {
        constructor() {
          this.api = { sendMessage: async () => {
            throw Object.assign(new Error('provider response'), { error_code: status });
          } };
        }
      }
    });
    await assert.rejects(sender({ notification, scope }), error => error.code === code);
  }
});

test('sender rejects unbounded or missing customer-facing message', async () => {
  const sender = createTelegramResultNotificationSender({
    repository: { async resolveAuthorizedDeliveryTarget() { throw new Error('must not resolve'); } },
    decryptToken: async () => 'token',
    BotClass: class {}
  });
  await assert.rejects(sender({ notification: { message: 'x'.repeat(3501) }, scope }), /bounded customer-facing/);
});
