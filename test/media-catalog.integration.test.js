'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('native media catalog requires owner-attested rights and enforces tenant and territory boundaries on PostgreSQL', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { createMediaCatalog } = require('../media-catalog');
  const { createProductEngineRecords } = require('../product-engine-records');
  const { createMediaWorkflow } = require('../product-engine-workflows/media');
  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const ownerTelegramUserId = String(750000000000 + Math.floor(Math.random() * 40000000000));
  let clientId;
  let projectId;
  let otherClientId;
  let otherProjectId;
  let botId;
  let otherBotId;
  try {
    pool.options.ssl = false;
    const owner = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [ownerTelegramUserId, 'Media rights owner']
    );
    clientId = owner.rows[0].id;
    const project = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'media', 'spec_approved') RETURNING id`,
      [clientId, 'Media rights project ' + suffix]
    );
    projectId = project.rows[0].id;
    const otherTelegramUserId = String(Number(ownerTelegramUserId) + 1);
    const other = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [otherTelegramUserId, 'Other media tenant']
    );
    otherClientId = other.rows[0].id;
    const otherProject = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'media', 'spec_approved') RETURNING id`,
      [otherClientId, 'Other media project ' + suffix]
    );
    otherProjectId = otherProject.rows[0].id;
    const bot = await pool.query(
      'INSERT INTO telegram_bots (name, username, client_id, project_id) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Media customer bot ' + suffix, 'ci_media_' + suffix, clientId, projectId]
    );
    botId = bot.rows[0].id;
    const otherBot = await pool.query(
      'INSERT INTO telegram_bots (name, username, client_id, project_id) VALUES ($1, $2, $3, $4) RETURNING id',
      ['Other media customer bot ' + suffix, 'ci_other_media_' + suffix, otherClientId, otherProjectId]
    );
    otherBotId = otherBot.rows[0].id;

    const context = {
      tenant: { clientId: String(clientId), telegramUserId: ownerTelegramUserId },
      actor: { telegramUserId: ownerTelegramUserId },
      project: { id: String(projectId) }
    };
    const otherContext = {
      tenant: { clientId: String(otherClientId), telegramUserId: otherTelegramUserId },
      actor: { telegramUserId: otherTelegramUserId },
      project: { id: String(otherProjectId) }
    };
    const authorizeOwner = async ({ context: supplied, actorTelegramUserId, projectId: target }) =>
      supplied?.tenant?.telegramUserId === actorTelegramUserId &&
      supplied?.actor?.telegramUserId === actorTelegramUserId &&
      supplied?.project?.id === target &&
      actorTelegramUserId === ownerTelegramUserId;
    const catalog = createMediaCatalog({ pool, authorizeOwner });
    const sourceId = 'licensed-' + suffix;
    const now = Date.now();
    const source = await catalog.createSource({
      context, sourceId, name: 'Customer licensed library',
      rightsBasis: 'licensed', rightsReference: 'contract-' + suffix,
      allowedTerritories: ['TR'],
      validFrom: new Date(now - 60_000).toISOString(),
      validUntil: new Date(now + 86_400_000).toISOString()
    });
    assert.equal(source.status, 'pending');
    const itemId = 'asset-' + suffix;
    await catalog.createAsset({
      context, itemId, sourceId, title: 'Authorized media asset', kind: 'movie',
      summary: 'Licensed asset for the project', accessType: 'free',
      accessUrl: 'https://cdn.example.invalid/media/' + itemId,
      expiresAt: new Date(now + 3_600_000).toISOString()
    });
    assert.deepEqual(await catalog.searchCatalog({ context, query: 'Authorized', territory: 'TR' }), []);
    await catalog.approveSource({ context, sourceId });
    const rows = await catalog.searchCatalog({ context, query: 'Authorized', territory: 'TR' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source.status, 'approved');
    assert.equal(rows[0].source.rightsReference, 'contract-' + suffix);

    const details = await catalog.getCatalogItem({ context, itemId, territory: 'TR' });
    assert.equal(details.itemId, itemId);
    assert.equal(details.title, 'Authorized media asset');
    assert.equal(details.sourceName, 'Customer licensed library');
    assert.equal('accessUrl' in details, false);
    await assert.rejects(catalog.getCatalogItem({ context, itemId, territory: 'SY' }),
      /unavailable under current approved territorial rights/);
    await assert.rejects(catalog.getCatalogItem({ context: otherContext, itemId, territory: 'TR' }),
      /unavailable under current approved territorial rights/);
    // Exercise the production customer-bot server-reference resolver with verified tenant identity against
    // real PostgreSQL rows, including the active bot/project/tenant binding.
    const { createConversationServerValueResolver } = require('../customer-bot-worker');
    const resolveServerValues = createConversationServerValueResolver({ pool });
    const customerScope = {
      botId: String(botId), projectId: String(projectId),
      clientId: String(clientId), telegramUserId: ownerTelegramUserId
    };
    const mediaAccessSchema = {
      productKey: 'media', action: 'request_access',
      fields: [
        { name: 'itemId', source: 'server', required: true },
        { name: 'sourceId', source: 'server', required: true }
      ]
    };
    const serverReferences = await resolveServerValues({
      scope: customerScope, schema: mediaAccessSchema,
      serverContext: { itemId }
    });
    assert.deepEqual(serverReferences, { itemId, sourceId });
    const revalidatedReferences = await resolveServerValues({
      scope: customerScope, schema: mediaAccessSchema,
      answers: { territory: 'TR' },
      serverContext: { phase: 'before_dispatch', previousServerValues: serverReferences }
    });
    assert.deepEqual(revalidatedReferences, serverReferences);
    await assert.rejects(resolveServerValues({
      scope: { ...customerScope, botId: String(otherBotId) },
      schema: mediaAccessSchema, serverContext: { itemId }
    }), /unavailable, outside approved rights, or belongs to another project/);
    await assert.rejects(resolveServerValues({
      scope: customerScope, schema: mediaAccessSchema,
      answers: { territory: 'SY' },
      serverContext: { phase: 'before_dispatch', previousServerValues: serverReferences }
    }), /unavailable, outside approved rights, or belongs to another project/);

    assert.deepEqual(await catalog.searchCatalog({ context, query: 'Authorized', territory: 'SY' }), []);
    assert.deepEqual(await catalog.searchCatalog({ context: otherContext, query: 'Authorized', territory: 'TR' }), []);
    const mismatchedIdentityContext = {
      ...context,
      tenant: { ...context.tenant, telegramUserId: otherTelegramUserId }
    };
    assert.deepEqual(await catalog.searchCatalog({
      context: mismatchedIdentityContext, query: 'Authorized', territory: 'TR'
    }), []);
    await assert.rejects(catalog.resolveAuthorizedAsset({
      context: mismatchedIdentityContext, itemId, sourceId, territory: 'TR'
    }), /not available under current approved territorial rights/);

    const resolved = await catalog.resolveAuthorizedAsset({
      context, itemId, sourceId, territory: 'TR'
    });
    assert.equal(resolved.accessType, 'free');
    assert.equal(resolved.source.rightsBasis, 'licensed');
    await assert.rejects(catalog.resolveAuthorizedAsset({
      context, itemId, sourceId, territory: 'SY'
    }), /not available under current approved territorial rights/);
    await assert.rejects(catalog.resolveAuthorizedAsset({
      context: otherContext, itemId, sourceId, territory: 'TR'
    }), /not available under current approved territorial rights/);

    // Exercise the real media workflow and durable product-engine records
    // against the same PostgreSQL-backed, rights-enforcing native catalog.
    const records = createProductEngineRecords({ pool });
    const workflow = createMediaWorkflow({ records, media: catalog });
    const searchResult = await workflow.handle({
      action: 'search_catalog',
      payload: { query: 'Authorized', territory: 'TR' },
      context
    });
    assert.equal(searchResult.length, 1);
    assert.equal(searchResult[0].itemId, itemId);
    assert.equal(searchResult[0].sourceId, sourceId);

    const accessPayload = {
      itemId, sourceId, territory: 'TR',
      confirmed: true, idempotencyKey: 'media_access_' + suffix
    };
    const accessResult = await workflow.handle({
      action: 'request_access', payload: accessPayload, context
    });
    assert.equal(accessResult.created, true);
    assert.equal(accessResult.access.status, 'authorized');
    assert.equal(accessResult.access.result.sourceRightsReference, 'contract-' + suffix);
    assert.equal(accessResult.access.result.accessUrl, resolved.accessUrl);

    const replayedAccess = await workflow.handle({
      action: 'request_access', payload: accessPayload, context
    });
    assert.equal(replayedAccess.created, false);
    assert.equal(String(replayedAccess.access.id), String(accessResult.access.id));
    assert.equal(replayedAccess.access.status, 'authorized');

    // A replay must not return a previously issued URL after the owner
    // replaces the currently authorized asset URL.
    await pool.query(
      'UPDATE media_assets SET access_url = $1 WHERE project_id = $2 AND item_code = $3',
      ['https://cdn.example.invalid/media/replaced-' + itemId, projectId, itemId]
    );
    await assert.rejects(workflow.handle({
      action: 'request_access', payload: accessPayload, context
    }), /no longer matches the current authorized asset/);

    // PostgreSQL must stop returning an asset once its temporary access window expires.
    await pool.query(
      'UPDATE media_assets SET expires_at = $1 WHERE project_id = $2 AND item_code = $3',
      [new Date(now - 1000).toISOString(), projectId, itemId]
    );
    await assert.rejects(catalog.resolveAuthorizedAsset({
      context, itemId, sourceId, territory: 'TR'
    }), /not available under current approved territorial rights/);
    assert.deepEqual(await catalog.searchCatalog({
      context, query: 'Authorized', territory: 'TR'
    }), []);

    const paidItemId = 'paid-' + suffix;
    await catalog.createAsset({
      context, itemId: paidItemId, sourceId, title: 'Paid media asset',
      kind: 'movie', summary: 'Paid fixture must remain blocked', accessType: 'paid',
      accessUrl: 'https://cdn.example.invalid/media/paid-' + paidItemId,
      expiresAt: new Date(now + 3600000).toISOString()
    });
    await assert.rejects(workflow.handle({
      action: 'request_access',
      payload: {
        itemId: paidItemId, sourceId, territory: 'TR', confirmed: true,
        idempotencyKey: 'media_paid_' + suffix
      },
      context
    }), /Paid media access requires verified payment/);

    await assert.rejects(catalog.createSource({
      context: { ...context, actor: { telegramUserId: '9999' } },
      sourceId: 'forbidden', name: 'Forbidden source',
      rightsBasis: 'owned', rightsReference: 'fake',
      allowedTerritories: ['TR']
    }), /verified owner authorization/);
    await assert.rejects(catalog.createSource({
      context, sourceId: 'expired-' + suffix, name: 'Expired license',
      rightsBasis: 'licensed', rightsReference: 'expired-contract',
      allowedTerritories: ['TR'],
      validUntil: new Date(now - 1).toISOString()
    }), /invalid or expired/);
  } finally {
    if (botId) await pool.query('DELETE FROM telegram_bots WHERE id = $1', [botId]);
    if (otherBotId) await pool.query('DELETE FROM telegram_bots WHERE id = $1', [otherBotId]);
    if (projectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    if (otherProjectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [otherProjectId]);
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    if (otherClientId) await pool.query('DELETE FROM clients WHERE id = $1', [otherClientId]);
  }
});
