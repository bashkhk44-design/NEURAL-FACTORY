'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('durable conversation sessions enforce scope, CAS, replay safety and atomic outbox on disposable PostgreSQL', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { createProductEngineConversationRepository } = require('../product-engine-conversation-repository');
  const repository = createProductEngineConversationRepository({ pool });
  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const ownerTelegramUserId = String(700000000000 + Math.floor(Math.random() * 90000000000));
  const telegramUserId = String(800000000000 + Math.floor(Math.random() * 90000000000));
  let clientId;
  let projectId;
  let botId;
  const ownedBotIds = [];
  const ownedProjectIds = [];
  const ownedClientIds = [];

  async function createOwnedScope(userId, label) {
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [String(userId), 'Conversation owner ' + label]
    );
    const ownerClientId = client.rows[0].id;
    ownedClientIds.push(ownerClientId);
    const project = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'store', 'spec_approved') RETURNING id",
      [ownerClientId, 'Conversation owner project ' + label + ' ' + suffix]
    );
    const ownerProjectId = project.rows[0].id;
    ownedProjectIds.push(ownerProjectId);
    const bot = await pool.query(
      'INSERT INTO telegram_bots (name, username, client_id, project_id) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Conversation owner bot ' + label, 'ci_owner_' + label + '_' + suffix, ownerClientId, ownerProjectId]
    );
    const ownerBotId = bot.rows[0].id;
    ownedBotIds.push(ownerBotId);
    return repository.resolveBotScope({ botId: ownerBotId, telegramUserId: String(userId) });
  }

  try {
    pool.options.ssl = false;
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [ownerTelegramUserId, 'Conversation session integration']
    );
    clientId = client.rows[0].id;

    const project = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'store', 'spec_approved') RETURNING id",
      [clientId, 'Conversation session integration ' + suffix]
    );
    projectId = project.rows[0].id;

    const bot = await pool.query(
      'INSERT INTO telegram_bots (name, username, client_id, project_id) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Conversation session integration ' + suffix, 'ci_session_' + suffix, clientId, projectId]
    );
    botId = bot.rows[0].id;
    ownedClientIds.push(clientId);
    ownedProjectIds.push(projectId);
    ownedBotIds.push(botId);

    const scope = await repository.resolveBotScope({ botId, telegramUserId });
    assert.equal(String(scope.clientId), String(clientId));
    assert.equal(String(scope.projectId), String(projectId));

    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    const starts = await Promise.all([
      repository.createSession({
        scope, flowKey: 'store.checkout', stepKey: 'collect_items',
        state: { cart: [] }, expiresAt
      }),
      repository.createSession({
        scope, flowKey: 'store.checkout', stepKey: 'collect_items',
        state: { cart: [] }, expiresAt
      })
    ]);
    assert.equal(starts.filter(item => item.created).length, 1);
    assert.equal(starts.filter(item => !item.created).length, 1);
    const session = starts.find(item => item.created).session;
    assert.equal(Number(session.version), 1);

    const first = await repository.transitionFromUpdate({
      scope, sessionId: session.id, expectedVersion: 1, updateId: 0,
      updatePayload: { update_id: 0, text: 'add item' },
      flowKey: 'store.checkout', stepKey: 'confirm_cart',
      state: { cart: [{ productId: 'sku-1', quantity: 2 }] },
      status: 'active', expiresAt,
      outboxEvent: {
        type: 'store.quote_requested',
        dedupeKey: 'session-action-' + suffix,
        payload: { productId: 'sku-1', quantity: 2 }
      }
    });
    assert.equal(first.duplicate, false);
    assert.equal(Number(first.session.version), 2);
    assert.ok(first.outboxId);

    const firstClaim = await repository.claimOutboxBatch({
      workerId: 'worker-a', limit: 5, leaseSeconds: 10
    });
    assert.equal(firstClaim.length, 1);
    assert.equal(String(firstClaim[0].id), String(first.outboxId));
    assert.equal(String(firstClaim[0].client_telegram_user_id), ownerTelegramUserId);
    assert.equal(String(firstClaim[0].telegram_user_id), telegramUserId);
    const firstGeneration = String(firstClaim[0].lease_generation);
    assert.equal(firstClaim[0].locked_by, 'worker-a');

    await pool.query(
      "UPDATE product_engine_conversation_outbox SET locked_at = NOW() - INTERVAL '20 seconds' WHERE id = $1",
      [first.outboxId]
    );
    const reclaimed = await repository.claimOutboxBatch({
      workerId: 'worker-b', limit: 5, leaseSeconds: 10
    });
    assert.equal(reclaimed.length, 1);
    const secondGeneration = String(reclaimed[0].lease_generation);
    assert.notEqual(secondGeneration, firstGeneration);
    assert.equal(reclaimed[0].locked_by, 'worker-b');

    assert.equal(await repository.renewOutboxLease({
      id: first.outboxId, workerId: 'worker-a',
      leaseGeneration: firstGeneration, leaseSeconds: 10
    }), false);
    assert.equal(await repository.completeOutbox({
      id: first.outboxId, workerId: 'worker-a',
      leaseGeneration: firstGeneration, leaseSeconds: 10
    }), false);
    assert.equal(await repository.failOutbox({
      id: first.outboxId, workerId: 'worker-a',
      leaseGeneration: firstGeneration, error: 'stale worker',
      leaseSeconds: 10
    }), null);

    assert.equal(await repository.renewOutboxLease({
      id: first.outboxId, workerId: 'worker-b',
      leaseGeneration: secondGeneration, leaseSeconds: 10
    }), true);
    assert.equal(await repository.completeOutbox({
      id: first.outboxId, workerId: 'worker-b',
      leaseGeneration: secondGeneration, leaseSeconds: 10
    }), true);

    const duplicate = await repository.transitionFromUpdate({
      scope, sessionId: session.id, expectedVersion: 1, updateId: 0,
      updatePayload: { update_id: 0, text: 'add item' },
      flowKey: 'store.checkout', stepKey: 'confirm_cart',
      state: { cart: [{ productId: 'sku-1', quantity: 2 }] },
      status: 'active', expiresAt
    });
    assert.equal(duplicate.duplicate, true);

    await assert.rejects(repository.transitionFromUpdate({
      scope, sessionId: session.id, expectedVersion: 2, updateId: 0,
      updatePayload: { update_id: 0, text: 'different payload' },
      flowKey: 'store.checkout', stepKey: 'confirm_cart',
      state: {}, status: 'active', expiresAt
    }), /replayed with a different payload/);

    const stale = await repository.transitionFromUpdate({
      scope, sessionId: session.id, expectedVersion: 1, updateId: 1,
      updatePayload: { update_id: 1, text: 'late update' },
      flowKey: 'store.checkout', stepKey: 'collect_items',
      state: {}, status: 'active', expiresAt
    });
    assert.equal(stale.conflict, 'stale_version');
    assert.equal(Number(stale.currentVersion), 2);

    await assert.rejects(repository.transitionFromUpdate({
      scope, sessionId: session.id, expectedVersion: 2, updateId: 2,
      updatePayload: { update_id: 2, text: 'would enqueue duplicate action' },
      flowKey: 'store.checkout', stepKey: 'confirm_cart',
      state: { cart: [] }, status: 'active', expiresAt,
      outboxEvent: {
        type: 'store.quote_requested',
        dedupeKey: 'session-action-' + suffix,
        payload: { duplicate: true }
      }
    }), /Outbox deduplication key already exists/);

    const afterRollback = await repository.getSession(scope);
    assert.equal(Number(afterRollback.version), 2);
    const rolledBackReceipt = await pool.query(
      'SELECT id FROM product_engine_update_receipts WHERE bot_id = $1 AND update_id = 2',
      [botId]
    );
    assert.equal(rolledBackReceipt.rowCount, 0);

    const completed = await repository.transitionFromUpdate({
      scope, sessionId: session.id, expectedVersion: 2, updateId: 3,
      updatePayload: { update_id: 3, text: 'finish checkout' },
      flowKey: 'store.checkout', stepKey: 'completed',
      state: { orderDraft: 'saved' }, status: 'completed', expiresAt
    });
    assert.equal(completed.session.status, 'completed');
    assert.equal(Number(completed.session.version), 3);

    const next = await repository.createSession({
      scope, flowKey: 'store.checkout', stepKey: 'collect_items',
      state: { cart: [] }, expiresAt
    });
    assert.equal(next.created, true);

    const retryEvent = await repository.transitionFromUpdate({
      scope, sessionId: next.session.id, expectedVersion: 1, updateId: 5,
      updatePayload: { update_id: 5, text: 'create retryable event' },
      flowKey: 'store.checkout', stepKey: 'confirm_cart',
      state: { cart: [] }, status: 'active', expiresAt,
      outboxEvent: {
        type: 'store.quote_requested',
        dedupeKey: 'session-retry-' + suffix,
        payload: { productId: 'sku-2', quantity: 1 }
      }
    });
    assert.ok(retryEvent.outboxId);
    await pool.query(
      'UPDATE product_engine_conversation_outbox SET max_attempts = 2 WHERE id = $1',
      [retryEvent.outboxId]
    );
    const retryClaim1 = await repository.claimOutboxBatch({
      workerId: 'worker-c', limit: 5, leaseSeconds: 10
    });
    assert.equal(retryClaim1.length, 1);
    const failed1 = await repository.failOutbox({
      id: retryEvent.outboxId, workerId: 'worker-c',
      leaseGeneration: retryClaim1[0].lease_generation,
      error: 'temporary delivery failure', retryDelaySeconds: 0, leaseSeconds: 10
    });
    assert.equal(failed1.status, 'pending');

    const retryClaim2 = await repository.claimOutboxBatch({
      workerId: 'worker-d', limit: 5, leaseSeconds: 10
    });
    assert.equal(retryClaim2.length, 1);
    assert.equal(Number(retryClaim2[0].attempts), 2);
    assert.equal(await repository.completeOutbox({
      id: retryEvent.outboxId, workerId: 'worker-c',
      leaseGeneration: retryClaim1[0].lease_generation, leaseSeconds: 10
    }), false);
    const failed2 = await repository.failOutbox({
      id: retryEvent.outboxId, workerId: 'worker-d',
      leaseGeneration: retryClaim2[0].lease_generation,
      error: 'final delivery failure', retryDelaySeconds: 0, leaseSeconds: 10
    });
    assert.equal(failed2.status, 'dead_letter');
    assert.deepEqual(await repository.claimOutboxBatch({
      workerId: 'worker-e', limit: 5, leaseSeconds: 10
    }), []);

    const history = await pool.query(
      'SELECT COUNT(*)::int AS count FROM product_engine_conversation_sessions WHERE bot_id = $1 AND telegram_user_id = $2',
      [botId, telegramUserId]
    );
    assert.equal(history.rows[0].count, 2);

    const startScope = await createOwnedScope(String(Number(telegramUserId) + 2), 'atomic-start');
    const startPayload = { update_id: 50, callback_query: { data: 'start' } };
    const atomicStarts = await Promise.all([
      repository.createSessionFromUpdate({
        scope: startScope, flowKey: 'product_engine', stepKey: 'query',
        state: { productKey: 'media', action: 'search_catalog', answers: {}, serverValues: {}, confirmed: false },
        updateId: 50, updatePayload: startPayload, expiresAt
      }),
      repository.createSessionFromUpdate({
        scope: startScope, flowKey: 'product_engine', stepKey: 'query',
        state: { productKey: 'media', action: 'search_catalog', answers: {}, serverValues: {}, confirmed: false },
        updateId: 50, updatePayload: startPayload, expiresAt
      })
    ]);
    assert.equal(atomicStarts.filter(item => item.created).length, 1);
    assert.equal(atomicStarts.filter(item => item.duplicate).length, 1);
    await assert.rejects(repository.createSessionFromUpdate({
      scope: startScope, flowKey: 'product_engine', stepKey: 'query',
      state: { productKey: 'media', action: 'search_catalog', answers: {}, serverValues: {}, confirmed: false },
      updateId: 50, updatePayload: { update_id: 50, callback_query: { data: 'tampered' } }, expiresAt
    }), /replayed with a different payload/);
    const sameSession = await repository.createSessionFromUpdate({
      scope: startScope, flowKey: 'product_engine', stepKey: 'query',
      state: { productKey: 'media', action: 'search_catalog', answers: {}, serverValues: {}, confirmed: false },
      updateId: 51, updatePayload: { update_id: 51, message: { text: '/start' } }, expiresAt
    });
    assert.equal(sameSession.created, false);
    assert.equal(String(sameSession.session.id), String(atomicStarts.find(item => item.created).session.id));

    const immediateScope = await createOwnedScope(String(Number(telegramUserId) + 3), 'immediate');
    const immediatePayload = { update_id: 60, callback_query: { data: 'track' } };
    const immediate = await repository.createSessionFromUpdate({
      scope: immediateScope, flowKey: 'product_engine', stepKey: 'completed',
      state: { productKey: 'support', action: 'list_tickets', answers: {}, serverValues: {}, confirmed: false },
      status: 'completed', updateId: 60, updatePayload: immediatePayload, expiresAt,
      outboxEvent: {
        type: 'product_engine.dispatch',
        dedupeKey: 'conversation-start-' + suffix,
        payload: { productKey: 'support', action: 'list_tickets', payload: { limit: 20 } }
      }
    });
    assert.equal(immediate.created, true);
    assert.equal(immediate.session.status, 'completed');
    assert.ok(immediate.outboxId);
    const immediateRetry = await repository.createSessionFromUpdate({
      scope: immediateScope, flowKey: 'product_engine', stepKey: 'completed',
      state: { productKey: 'support', action: 'list_tickets', answers: {}, serverValues: {}, confirmed: false },
      status: 'completed', updateId: 60, updatePayload: immediatePayload, expiresAt,
      outboxEvent: {
        type: 'product_engine.dispatch',
        dedupeKey: 'conversation-start-retry-' + suffix,
        payload: { productKey: 'support', action: 'list_tickets', payload: { limit: 20 } }
      }
    });
    assert.equal(immediateRetry.duplicate, true);
    const immediateHistory = await pool.query(
      'SELECT COUNT(*)::int AS count FROM product_engine_conversation_sessions WHERE bot_id = $1 AND telegram_user_id = $2',
      [immediateScope.botId, immediateScope.telegramUserId]
    );
    assert.equal(immediateHistory.rows[0].count, 1);

    const otherScope = await createOwnedScope(String(Number(telegramUserId) + 1), 'other-user');
    await assert.rejects(repository.transitionFromUpdate({
      scope: otherScope, sessionId: session.id, expectedVersion: 3, updateId: 4,
      updatePayload: { update_id: 4, text: 'cross-user attempt' },
      flowKey: 'store.checkout', stepKey: 'tampered',
      state: {}, status: 'active', expiresAt
    }));
  } finally {
    if (ownedBotIds.length) {
      await pool.query('DELETE FROM product_engine_conversation_outbox WHERE bot_id = ANY($1::bigint[])', [ownedBotIds]);
      await pool.query('DELETE FROM product_engine_update_receipts WHERE bot_id = ANY($1::bigint[])', [ownedBotIds]);
      await pool.query('DELETE FROM product_engine_conversation_sessions WHERE bot_id = ANY($1::bigint[])', [ownedBotIds]);
      await pool.query('DELETE FROM telegram_bots WHERE id = ANY($1::bigint[])', [ownedBotIds]);
    }
    if (ownedProjectIds.length) await pool.query('DELETE FROM client_projects WHERE id = ANY($1::bigint[])', [ownedProjectIds]);
    if (ownedClientIds.length) await pool.query('DELETE FROM clients WHERE id = ANY($1::bigint[])', [ownedClientIds]);
    await pool.end();
  }
});
