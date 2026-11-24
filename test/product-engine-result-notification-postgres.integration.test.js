'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('result notification worker persists, retries and delivers a tenant-scoped PostgreSQL notification', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { createProductEngineConversationRepository } = require('../product-engine-conversation-repository');
  const { createProductEngineResultNotificationRepository } = require('../product-engine-result-notification-repository');
  const { createProductEngineResultNotificationWorker } = require('../product-engine-result-notification-worker');

  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const ownerTelegramUserId = String(700000000000 + Math.floor(Math.random() * 90000000000));
  let clientId;
  let projectId;
  let botId;

  try {
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [ownerTelegramUserId, 'Result notification PostgreSQL integration']
    );
    clientId = client.rows[0].id;

    const project = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'store', 'spec_approved') RETURNING id",
      [clientId, 'Result notification PostgreSQL integration ' + suffix]
    );
    projectId = project.rows[0].id;

    const telegramBot = await pool.query(
      'INSERT INTO telegram_bots (name, username, client_id, project_id) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Result notification PostgreSQL integration ' + suffix, 'ci_result_notice_' + suffix, clientId, projectId]
    );
    botId = telegramBot.rows[0].id;

    const conversationRepository = createProductEngineConversationRepository({ pool });
    const notificationRepository = createProductEngineResultNotificationRepository({ pool });
    const scope = await conversationRepository.resolveBotScope({
      botId: String(botId),
      telegramUserId: ownerTelegramUserId
    });

    // The fixture has no approved release authorization or active credential.
    // The production repository must therefore refuse to resolve a delivery target.
    assert.equal(await notificationRepository.resolveAuthorizedDeliveryTarget({
      botId: String(botId),
      projectId: String(projectId),
      clientId: String(clientId),
      telegramUserId: ownerTelegramUserId
    }), null);
    const { createTelegramResultNotificationSender } = require('../product-engine-result-notification-sender');
    let unauthorizedDecryptions = 0;
    const unauthorizedSender = createTelegramResultNotificationSender({
      repository: notificationRepository,
      decryptToken: async () => { unauthorizedDecryptions++; return 'must-not-decrypt'; },
      BotClass: class { constructor() { throw new Error('must-not-construct Telegram client'); } }
    });
    await assert.rejects(unauthorizedSender({
      notification: { resultId: 'unauthorized', status: 'succeeded', message: 'No send' },
      scope: {
        botId: String(botId),
        projectId: String(projectId),
        clientId: String(clientId),
        telegramUserId: ownerTelegramUserId
      }
    }), error => error.code === 'NOTIFICATION_TARGET_BLOCKED');
    assert.equal(unauthorizedDecryptions, 0);
    const created = await conversationRepository.createSessionFromUpdate({
      scope,
      flowKey: 'product_engine',
      stepKey: 'completed',
      state: {
        productKey: 'media',
        action: 'search_catalog',
        answers: { query: 'film', territory: 'TR' },
        serverValues: {},
        confirmed: false
      },
      status: 'completed',
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      updateId: '930000001',
      updatePayload: { update_id: 930000001, message: { text: 'test completed dispatch' } },
      outboxEvent: {
        type: 'product_engine.dispatch',
        dedupeKey: 'result-notification-' + suffix,
        payload: {
          productKey: 'media',
          action: 'search_catalog',
          payload: { query: 'film', territory: 'TR' }
        }
      }
    });
    assert.equal(created.created, true);
    assert.ok(created.outboxId);

    const claimedOutbox = await conversationRepository.claimOutboxBatch({
      workerId: 'notification-fixture-dispatch',
      limit: 1,
      leaseSeconds: 30
    });
    assert.equal(claimedOutbox.length, 1);
    const notificationPayload = {
      resultId: 'result-' + suffix,
      status: 'succeeded',
      message: 'تم تجهيز نتائج طلبك.'
    };
    const persisted = await conversationRepository.completeOutboxWithNotification({
      id: String(created.outboxId),
      workerId: 'notification-fixture-dispatch',
      leaseGeneration: String(claimedOutbox[0].lease_generation),
      leaseSeconds: 30,
      notificationKind: 'execution_result',
      payload: notificationPayload
    });
    assert.equal(persisted.completed, true);
    assert.ok(persisted.notificationId);

    const firstDeliveryAttempts = [];
    const retryWorker = createProductEngineResultNotificationWorker({
      repository: notificationRepository,
      workerId: 'notification-retry-ci',
      batchSize: 5,
      leaseSeconds: 30,
      heartbeatIntervalMs: 1000,
      retryBaseSeconds: 1,
      retryMaxSeconds: 10,
      logger: { error() {} },
      deliver: async input => {
        firstDeliveryAttempts.push(input);
        throw Object.assign(new Error('offline Telegram test adapter'), {
          code: 'TELEGRAM_SERVER_ERROR'
        });
      }
    });
    const retried = await retryWorker.processBatch();
    assert.equal(retried.claimed, 1);
    assert.equal(retried.retried, 1);
    assert.equal(firstDeliveryAttempts.length, 1);
    assert.deepEqual(firstDeliveryAttempts[0].scope, {
      botId: String(botId),
      projectId: String(projectId),
      clientId: String(clientId),
      telegramUserId: ownerTelegramUserId
    });

    const pending = await pool.query(
      'SELECT status, attempts, last_error_code FROM product_engine_result_notifications WHERE id = $1',
      [persisted.notificationId]
    );
    assert.equal(pending.rowCount, 1);
    assert.equal(pending.rows[0].status, 'pending');
    assert.equal(Number(pending.rows[0].attempts), 1);
    assert.equal(pending.rows[0].last_error_code, 'TELEGRAM_SERVER_ERROR');

    // Make the retry immediately eligible without waiting on wall-clock backoff.
    await pool.query(
      'UPDATE product_engine_result_notifications SET available_at = NOW() - INTERVAL \'1 second\' WHERE id = $1',
      [persisted.notificationId]
    );


    const deliveredMessages = [];
    class OfflineTelegramBot {
      constructor(token) {
        assert.equal(token, 'test-only-decrypted-token');
        this.api = {
          async sendMessage(chatId, message) {
            deliveredMessages.push({ chatId, message });
            return { message_id: deliveredMessages.length };
          }
        };
      }
    }
    const senderRepository = {
      async resolveAuthorizedDeliveryTarget(input) {
        assert.deepEqual(input, {
          botId: String(botId),
          projectId: String(projectId),
          clientId: String(clientId),
          telegramUserId: ownerTelegramUserId
        });
        return {
          id: String(botId),
          project_id: String(projectId),
          client_id: String(clientId),
          telegram_user_id: ownerTelegramUserId,
          transport_mode: 'webhook',
          token_ciphertext: 'test-ciphertext',
          token_iv: 'test-iv',
          token_auth_tag: 'test-auth-tag'
        };
      }
    };
    const deliver = createTelegramResultNotificationSender({
      repository: senderRepository,
      decryptToken: async target => {
        assert.equal(target.token_ciphertext, 'test-ciphertext');
        return 'test-only-decrypted-token';
      },
      BotClass: OfflineTelegramBot
    });
    const deliveryWorker = createProductEngineResultNotificationWorker({
      repository: notificationRepository,
      workerId: 'notification-delivery-ci',
      batchSize: 5,
      leaseSeconds: 30,
      heartbeatIntervalMs: 1000,
      logger: { error() {} },
      deliver
    });
    const delivered = await deliveryWorker.processBatch();
    assert.equal(delivered.claimed, 1);
    assert.equal(delivered.delivered, 1);
    assert.equal(deliveredMessages.length, 1);
    assert.equal(deliveredMessages[0].chatId, ownerTelegramUserId);
    assert.equal(deliveredMessages[0].message, notificationPayload.message);

    const finalState = await pool.query(
      'SELECT status, attempts, delivered_at, last_error_code FROM product_engine_result_notifications WHERE id = $1',
      [persisted.notificationId]
    );
    assert.equal(finalState.rowCount, 1);
    assert.equal(finalState.rows[0].status, 'delivered');
    assert.equal(Number(finalState.rows[0].attempts), 2);
    assert.ok(finalState.rows[0].delivered_at);
    assert.equal(finalState.rows[0].last_error_code, null);
  } finally {
    if (botId) {
      await pool.query('DELETE FROM product_engine_result_notifications WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_outbox WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_update_receipts WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM product_engine_conversation_sessions WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM telegram_bots WHERE id = $1', [botId]);
    }
    if (projectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
  }
});
