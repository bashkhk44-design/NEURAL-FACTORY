'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createProductEngineWorkerSupervisor } = require('../product-engine-worker-supervisor');

test('supervisor runs both durable product-engine workers and awaits them on shutdown', async () => {
  const calls = { conversation: 0, notifications: 0 };
  const worker = key => ({
    async processBatch() {
      calls[key] += 1;
      return { claimed: 0 };
    }
  });
  const options = [];
  const metrics = { increment() {}, observe() {} };
  const runtime = {
    createConversationOutboxWorker(input) {
      options.push(input);
      return worker('conversation');
    },
    createResultNotificationWorker(input) {
      options.push(input);
      return worker('notifications');
    }
  };
  const supervisor = createProductEngineWorkerSupervisor({
    runtime,
    workerId: 'test-worker',
    pollIntervalMs: 10,
    errorRetryMs: 10,
    logger: { error() {} },
    metrics
  });

  await supervisor.start();
  await supervisor.start();
  await new Promise(resolve => setTimeout(resolve, 35));
  await supervisor.stop();
  const completedAtStop = { ...calls };
  await new Promise(resolve => setTimeout(resolve, 25));

  assert.deepEqual(options, [
    { workerId: 'test-worker:conversation', metrics },
    { workerId: 'test-worker:notifications', metrics }
  ]);
  assert.ok(completedAtStop.conversation >= 2);
  assert.ok(completedAtStop.notifications >= 2);
  assert.deepEqual(calls, completedAtStop);
  await supervisor.stop();
});

test('supervisor retries a failed worker without terminating its sibling', async () => {
  let conversationAttempts = 0;
  let notificationAttempts = 0;
  const logs = [];
  const supervisor = createProductEngineWorkerSupervisor({
    runtime: {
      createConversationOutboxWorker: () => ({
        async processBatch() {
          conversationAttempts += 1;
          if (conversationAttempts === 1) throw new Error('transient database failure');
          return { claimed: 0 };
        }
      }),
      createResultNotificationWorker: () => ({
        async processBatch() {
          notificationAttempts += 1;
          return { claimed: 0 };
        }
      })
    },
    workerId: 'retry-worker',
    pollIntervalMs: 10,
    errorRetryMs: 10,
    logger: { error(...args) { logs.push(args); } }
  });
  await supervisor.start();
  await new Promise(resolve => setTimeout(resolve, 45));
  await supervisor.stop();
  assert.ok(conversationAttempts >= 2);
  assert.ok(notificationAttempts >= 2);
  assert.doesNotMatch(JSON.stringify(logs), /transient database failure/);
  assert.match(JSON.stringify(logs), /Product engine worker failed/);
});
