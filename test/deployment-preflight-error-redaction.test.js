'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('deployment preflight worker has no direct raw error.message logging sinks', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'deployment-preflight-worker.js'), 'utf8');
  assert.doesNotMatch(source, /\berror\.message\b/);
  assert.match(source, /safeErrorSummary/);
  assert.match(source, /Deployment preflight worker startup failed/);
});
