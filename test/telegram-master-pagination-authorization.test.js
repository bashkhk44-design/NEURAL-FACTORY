'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'telegram-master.js'), 'utf8');

function callbackHandler(pattern) {
  const start = source.indexOf(pattern);
  assert.notEqual(start, -1, 'callback route must be registered: ' + pattern);
  const end = source.indexOf('\n});', start);
  assert.notEqual(end, -1, 'callback route must terminate: ' + pattern);
  return source.slice(start, end + 4);
}

test('add-project pagination callback requires admin and an active pending token session', () => {
  const handler = callbackHandler('bot.callbackQuery(/^bot:add-page:');
  assert.match(handler, /if \(!isAdmin\(ctx\)\)/);
  assert.match(handler, /pendingAdds\.get\(ctx\.from\.id\)/);
  assert.match(handler, /pending\.step !== 'project' \|\| !pending\.token/);
  assert.match(handler, /showEligibleProjectSelection/);
});

test('assign-project pagination callback requires administrator authorization', () => {
  const handler = callbackHandler('bot.callbackQuery(/^bot:assign-page:');
  assert.match(handler, /if \(!isAdmin\(ctx\)\)/);
  assert.match(handler, /showEligibleProjectSelection/);
  assert.match(handler, /bot:assign-project:/);
});
