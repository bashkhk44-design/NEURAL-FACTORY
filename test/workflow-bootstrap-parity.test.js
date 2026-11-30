'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

function extractRunScripts(workflow) {
  const lines = workflow.split(/\r?\n/);
  const scripts = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^\s+run:\s*\|\s*$/.test(lines[i])) continue;
    const indent = lines[i].match(/^\s*/)[0].length;
    const body = [];
    for (i += 1; i < lines.length; i += 1) {
      if (lines[i].trim() && lines[i].match(/^\s*/)[0].length <= indent) {
        i -= 1;
        break;
      }
      body.push(lines[i].slice(Math.min(lines[i].match(/^\s*/)[0].length, indent + 2)));
    }
    const joined = body.join('\n');
    const heredoc = /node\s+<<['"]?([A-Z_]+)['"]?\s*\n([\s\S]*?)\n\s*\1\s*(?:\n|$)/g;
    for (const match of joined.matchAll(heredoc)) {
      scripts.push({ marker: match[1], source: match[2] });
    }
  }
  return scripts;
}

function isWorkflowDisabled(workflow) {
  return /jobs:\s*[\s\S]*?bootstrap:\s*\n\s+if:\s*\$\{\{\s*false\s*\}\}/.test(workflow);
}

test('Neon bootstrap and migration workflow embedded Node scripts parse without execution', () => {
  for (const file of [
    '.github/workflows/neon-staging-bootstrap.yml',
    '.github/workflows/neon-staging-migrations.yml'
  ]) {
    const workflow = fs.readFileSync(path.join(root, file), 'utf8');
    if (file.endsWith('neon-staging-bootstrap.yml') && isWorkflowDisabled(workflow)) {
      assert.doesNotMatch(workflow, /node\s+<<|npm run db:migrate|initDatabase\(\)|\bGRANT\s+/i);
      continue;
    }
    const scripts = extractRunScripts(workflow);
    assert.ok(scripts.length > 0, file + ' must contain checked Node heredoc scripts');
    scripts.forEach((script, index) => {
      assert.doesNotThrow(
        () => new vm.Script(script.source, { filename: file + '#node-heredoc-' + index }),
        file + ' embedded Node script ' + index + ' must be syntactically valid'
      );
    });
  }
});

test('Neon bootstrap is either fail-closed or keeps schema initialization, migrations, grants, and verification in safe order', () => {
  const workflow = fs.readFileSync(
    path.join(root, '.github/workflows/neon-staging-bootstrap.yml'),
    'utf8'
  );

  if (isWorkflowDisabled(workflow)) {
    assert.match(workflow, /name: Neon Staging Bootstrap \(DISABLED\)/);
    assert.doesNotMatch(workflow, /npm run db:migrate|initDatabase\(\)|\bGRANT\s+/i);
    return;
  }

  const initialize = workflow.indexOf('- name: Initialize application schema as owner');
  const migrate = workflow.indexOf('- name: Apply database migrations as owner');
  const grants = workflow.indexOf('- name: Grant application runtime permissions');
  const idempotency = workflow.indexOf('- name: Verify migration idempotency');
  const verify = workflow.indexOf('- name: Verify schema and application access');

  assert.ok(initialize >= 0 && migrate > initialize);
  assert.ok(grants > migrate && idempotency > grants && verify > idempotency);

  const db = fs.readFileSync(path.join(root, 'db.js'), 'utf8');
  const initStart = db.indexOf('async function initDatabase()');
  const initEnd = db.indexOf('\nasync function verifyDatabaseSchema()', initStart);
  assert.ok(initStart >= 0 && initEnd > initStart, 'db.js must expose the expected initDatabase implementation');
  const initBody = db.slice(initStart, initEnd);
  assert.match(initBody, /CREATE TABLE IF NOT EXISTS telegram_bots/);
  assert.match(initBody, /ALTER TABLE telegram_bots/);
  assert.match(initBody, /await initProjectDatabase\(\)/);
});

test('manual Neon migration workflow tests the maintained migration runner test file', () => {
  const workflow = fs.readFileSync(
    path.join(root, '.github/workflows/neon-staging-migrations.yml'),
    'utf8'
  );
  assert.match(workflow, /node --test test\/migration-runner\.test\.js/);
  assert.ok(fs.existsSync(path.join(root, 'test/migration-runner.test.js')));
});
