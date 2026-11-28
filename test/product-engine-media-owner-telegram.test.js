'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { splitFields, createMediaOwnerTelegram } = require('../product-engine-media-owner-telegram');

function fakeBot() {
  const commands = new Map();
  return {
    commands,
    command(name, handler) { commands.set(name, handler); }
  };
}

function fakeContext(match, fromId = 123, chatType = 'private') {
  return {
    match,
    from: { id: fromId },
    chat: { id: fromId, type: chatType },
    replies: [],
    async reply(message) { this.replies.push(message); return message; }
  };
}

test('splitFields requires an exact field count and non-empty values', () => {
  assert.deepEqual(splitFields('1|abc|name', 3), ['1', 'abc', 'name']);
  assert.equal(splitFields('1|abc', 3), null);
  assert.equal(splitFields('1||name', 3), null);
});

test('media owner commands register source, approval and asset operations', async () => {
  const queries = [];
  const calls = [];
  const pool = {
    async query(sql, params) {
      queries.push({ sql, params });
      return { rowCount: 1, rows: [{ project_id: '7', client_id: '9', telegram_user_id: '123' }] };
    }
  };
  const service = { mediaCatalog: {
    async createSource(input) { calls.push(['source', input]); return { sourceId: input.sourceId }; },
    async approveSource(input) { calls.push(['approve', input]); return { sourceId: input.sourceId }; },
    async createAsset(input) { calls.push(['asset', input]); return { itemId: input.itemId }; }
  } };
  const bot = fakeBot();
  createMediaOwnerTelegram({ pool, service, authorizeOwner: async ({ context, actorTelegramUserId }) => actorTelegramUserId === context.tenant.telegramUserId, logger: { error() {} } }).register(bot);

  const source = fakeContext('7|src1|Library|licensed|license-ref|US,TR|none');
  await bot.commands.get('media-source')(source);
  assert.match(source.replies[0], /pending/);
  assert.equal(calls[0][1].context.tenant.clientId, '9');
  assert.deepEqual(calls[0][1].allowedTerritories, ['US', 'TR']);

  const approval = fakeContext('7|src1');
  await bot.commands.get('media-approve')(approval);
  assert.match(approval.replies[0], /تم اعتماد المصدر/);

  const asset = fakeContext('7|item1|src1|Title|movie|free|2030-01-01T00:00:00.000Z|https://media.example/item|Summary');
  await bot.commands.get('media-asset')(asset);
  assert.match(asset.replies[0], /دون إظهار رابط الوصول/);
  assert.equal(calls[2][1].accessUrl, 'https://media.example/item');
  assert.equal(queries.length, 3);
});

test('media owner commands reject group chats before reading project context', async () => {
  let queried = false;
  const bot = fakeBot();
  createMediaOwnerTelegram({
    pool: { async query() { queried = true; return { rowCount: 0, rows: [] }; } },
    service: { mediaCatalog: {} },
    authorizeOwner: async () => true,
    logger: { error() {} }
  }).register(bot);
  const ctx = fakeContext('7|src1', 123, 'group');
  await bot.commands.get('media-approve')(ctx);
  assert.equal(queried, false);
  assert.match(ctx.replies[0], /تعذر تنفيذ/);
});

test('media owner commands reject malformed project IDs without querying', async () => {
  let queried = false;
  const bot = fakeBot();
  createMediaOwnerTelegram({
    pool: { async query() { queried = true; return { rowCount: 0, rows: [] }; } },
    service: { mediaCatalog: {} },
    authorizeOwner: async () => true,
    logger: { error() {} }
  }).register(bot);
  const ctx = fakeContext('bad-id|src1');
  await bot.commands.get('media-approve')(ctx);
  assert.equal(queried, false);
});


test('media owner commands reject an actor who is not the project owner', async () => {
  let invoked = false;
  const bot = fakeBot();
  createMediaOwnerTelegram({
    pool: { async query() { return { rowCount: 1, rows: [{ project_id: '7', client_id: '9', telegram_user_id: '999' }] }; } },
    service: { mediaCatalog: { async approveSource() { invoked = true; return { sourceId: 'src1' }; } } },
    authorizeOwner: async ({ context, actorTelegramUserId }) => actorTelegramUserId === context.tenant.telegramUserId,
    logger: { error() {} }
  }).register(bot);
  const ctx = fakeContext('7|src1', 123);
  await bot.commands.get('media-approve')(ctx);
  assert.equal(invoked, false);
  assert.match(ctx.replies[0], /تعذر تنفيذ/);
});
