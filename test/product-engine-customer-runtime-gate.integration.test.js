'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('real customer Telegram command handler exposes only the approved ready Store browse capability', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { createProductEngineTelegramRuntime } = require('../product-engine-telegram-runtime');
  const { registerCustomerBotHandlers } = require('../customer-bot');
  const { listProductEngines } = require('../product-engine-registry');
  const { createCapabilityProfile, addCapability, approveCapabilityProfile } = require('../project-capabilities');

  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const ownerTelegramUserId = String(700000000000 + Math.floor(Math.random() * 90000000000));
  let clientId;
  let projectId;
  let botId;

  const { Bot } = require('grammy');
  const replies = [];
  const bot = new Bot('123456:TEST_ONLY_CUSTOMER_HANDLER_TOKEN', {
    botInfo: {
      id: 123456,
      is_bot: true,
      first_name: 'Customer Integration Bot',
      username: 'customer_integration_test_bot'
    }
  });
  bot.api.config.use(async (_previous, method, payload) => {
    if (method !== 'sendMessage') {
      throw new Error('Unexpected Telegram API method in offline integration test: ' + method);
    }
    replies.push(payload.text);
    return {
      ok: true,
      result: {
        message_id: replies.length,
        date: 1,
        chat: { id: Number(payload.chat_id), type: 'private' },
        text: payload.text
      }
    };
  });

  function commandUpdate(updateId, text, telegramUserId) {
    const command = text.split(/\s+/, 1)[0];
    return {
      update_id: updateId,
      message: {
        message_id: updateId,
        date: 1,
        from: { id: Number(telegramUserId), is_bot: false, first_name: 'Integration' },
        chat: { id: Number(telegramUserId), type: 'private' },
        text,
        entities: [{ offset: 0, length: command.length, type: 'bot_command' }]
      }
    };
  }

  try {
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [ownerTelegramUserId, 'Customer runtime gate integration']
    );
    clientId = client.rows[0].id;

    const project = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'store', 'spec_approved') RETURNING id",
      [clientId, 'Customer runtime gate integration ' + suffix]
    );
    projectId = project.rows[0].id;
    await pool.query(
      `INSERT INTO project_specs (project_id, version, spec, status, approved_at)
       VALUES ($1, 1, '{"requirements":["browse products"]}'::jsonb, 'approved', NOW())`,
      [projectId]
    );
    const capabilityProfile = await createCapabilityProfile({
      projectId, specVersion: 1, productKey: 'store', productVersion: 1
    });
    await addCapability({
      profileId: capabilityProfile.id,
      capabilityKey: 'browse_products',
      capabilityVersion: 1,
      configuration: {}
    });
    await approveCapabilityProfile(capabilityProfile.id, 'ci-runtime-gate');

    const telegramBot = await pool.query(
      'INSERT INTO telegram_bots (name, username, client_id, project_id) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Customer runtime gate integration ' + suffix, 'ci_runtime_gate_' + suffix, clientId, projectId]
    );
    botId = telegramBot.rows[0].id;

    const runtime = createProductEngineTelegramRuntime({
      pool,
      adminId: ownerTelegramUserId
    });
    const engines = listProductEngines();
    assert.equal(engines.length, 9);
    assert.equal(runtime.service.engineReadiness.length, 9);
    for (const engine of runtime.service.engineReadiness) {
      assert.equal(engine.ready, false, engine.productKey + ' must remain contract-only');
      assert.equal(engine.implementationStatus, 'contract_only');
    }
    const storeReadiness = runtime.service.engineReadiness.find(item => item.productKey === 'store');
    assert.equal(storeReadiness.capabilities.browse_products.ready, true);
    assert.equal(storeReadiness.ready, false);

    const directResult = await runtime.service.dispatch({
      clientTelegramUserId: ownerTelegramUserId,
      projectId: String(projectId),
      productKey: 'store',
      action: 'browse_products',
      payload: {}
    });
    assert.deepEqual(directResult, []);
    await assert.rejects(runtime.service.dispatch({
      clientTelegramUserId: ownerTelegramUserId,
      projectId: String(projectId),
      productKey: 'store',
      action: 'request_checkout_quote',
      payload: {}
    }), /not enabled for runtime execution/);

    registerCustomerBotHandlers(bot, {
      id: Number(botId),
      project_id: Number(projectId),
      client_id: Number(clientId),
      name: 'Customer runtime gate integration'
    }, { productEngineTelegramRuntime: runtime });

    await bot.handleUpdate(commandUpdate(910000, '/products', ownerTelegramUserId));
    assert.match(replies.at(-1), /المتجر/);

    const browseUpdate = commandUpdate(910002, '/engine store browse_products', ownerTelegramUserId);
    await bot.handleUpdate(browseUpdate);
    assert.equal(replies.at(-1), 'ما الذي تبحث عنه؟');

    const blockedStoreUpdate = commandUpdate(910003, '/engine store request_checkout_quote', ownerTelegramUserId);
    await bot.handleUpdate(blockedStoreUpdate);
    assert.equal(replies.at(-1), 'هذا المحرك غير جاهز للتشغيل حالياً.');

    const mediaUpdate = commandUpdate(910001, '/engine media search_catalog', ownerTelegramUserId);
    await bot.handleUpdate(mediaUpdate);
    assert.equal(replies.at(-1), 'هذا المحرك غير جاهز للتشغيل حالياً.');

    const sessions = await pool.query(
      'SELECT id FROM product_engine_conversation_sessions WHERE bot_id = $1',
      [botId]
    );
    assert.equal(sessions.rowCount, 1);

    const blockedReceipts = await pool.query(
      'SELECT id FROM product_engine_update_receipts WHERE bot_id = $1 AND update_id = ANY($2::bigint[])',
      [botId, [String(blockedStoreUpdate.update_id), String(mediaUpdate.update_id)]]
    );
    assert.equal(blockedReceipts.rowCount, 0);
  } finally {
    if (botId) await pool.query('DELETE FROM telegram_bots WHERE id = $1', [botId]);
    // The approved capability profile and its specification are immutable audit records.
    // Keep their owning project/client rows in this disposable CI database rather than
    // attempting a destructive cleanup that the schema intentionally rejects.
  }
});
