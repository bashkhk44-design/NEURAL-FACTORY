'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  assertAuthorizedManager,
  assertTelegramUserId
} = require('../project-authorization');

test('manager authorization accepts only the configured manager identity', () => {
  process.env.TELEGRAM_ADMIN_ID = '123456';
  assert.equal(assertAuthorizedManager('123456'), true);
  assert.throws(() => assertAuthorizedManager('654321'), /غير مصرح/);
  assert.throws(() => assertAuthorizedManager('not-a-number'), /معرّف المدير غير صالح/);
});

test('Telegram identity validation rejects malformed customer identifiers', () => {
  assert.equal(assertTelegramUserId('987654'), true);
  assert.throws(() => assertTelegramUserId(''), /معرّف Telegram غير صالح/);
});

test('sensitive project services enforce manager authorization before database access', () => {
  const release = fs.readFileSync(path.join(__dirname, '..', 'project-release.js'), 'utf8');
  const approvals = fs.readFileSync(path.join(__dirname, '..', 'project-approvals.js'), 'utf8');
  const jobs = fs.readFileSync(path.join(__dirname, '..', 'project-ai-jobs.js'), 'utf8');

  assert.match(release, /async function createReleaseCandidate[\s\S]*?assertAuthorizedManager\(adminTelegramId\)/);
  assert.match(release, /async function authorizeDeployment[\s\S]*?assertAuthorizedManager\(telegramUserId\)/);
  assert.match(release, /role === 'manager'\) assertAuthorizedManager\(telegramUserId\)/);
  assert.match(approvals, /async function getProjectApprovalState[\s\S]*?assertAuthorizedManager\(adminTelegramId\)/);
  assert.match(approvals, /async function approveProjectMilestone[\s\S]*?assertAuthorizedManager\(adminTelegramId\)/);
  assert.match(jobs, /async function createProjectAiJob[\s\S]*?assertAuthorizedManager\(adminTelegramId\)/);
});

test('release candidate reads enforce role and customer ownership in SQL', () => {
  const release = fs.readFileSync(path.join(__dirname, '..', 'project-release.js'), 'utf8');
  assert.match(release, /async function getReleaseCandidate\(releaseId, \{ role = 'manager', telegramUserId \} = \{\}\)/);
  assert.match(release, /c\.telegram_user_id = \$3/);
  assert.match(release, /role === 'customer'\) assertTelegramUserId\(telegramUserId\)/);
});


test('pipeline and preflight status callers pass manager identity to guarded services', () => {
  const pipeline = fs.readFileSync(path.join(__dirname, '..', 'project-pipeline.js'), 'utf8');
  const telegram = fs.readFileSync(path.join(__dirname, '..', 'telegram-master.js'), 'utf8');

  assert.match(pipeline, /getProjectApprovalState\(\{[\s\S]*?designJobId: designJob\.id,[\s\S]*?adminTelegramId\s*\n\s*\}\)/);
  assert.match(telegram, /project:deploy:preflight-status:[\s\S]*?getReleaseCandidate\(ctx\.match\[1\], \{[\s\S]*?role: 'manager', telegramUserId: ctx\.from\.id/);
});
