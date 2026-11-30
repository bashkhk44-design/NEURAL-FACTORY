'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function read(file) {
  return fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
}

test('Telegram ANALYST callback enqueues work instead of running the model inline', () => {
  const source = read('telegram-master.js');
  const start = source.indexOf('bot.callbackQuery(/^project:ai:');
  const end = source.indexOf('bot.callbackQuery(/^project:clarify:', start);
  const handler = source.slice(start, end);

  assert.notEqual(start, -1);
  assert.match(handler, /createProjectAiJob/);
  assert.match(handler, /طابور التنفيذ الخلفي/);
  assert.doesNotMatch(handler, /startProjectAiJobAttempt/);
  assert.doesNotMatch(handler, /analyzeProject\s*\(/);
});

test('project list does not expose DESIGNER or full execution before analyst readiness', () => {
  const source = read('telegram-master.js');
  const start = source.indexOf('async function showProjects');
  const end = source.indexOf('function menu', start);
  const listing = source.slice(start, end);

  assert.match(listing, /project:ai:/);
  assert.doesNotMatch(listing, /project:design:|project:pipeline:/);
});

test('Telegram DESIGNER callback requires current ready analysis and enqueues a durable job', () => {
  const source = read('telegram-master.js');
  const start = source.indexOf('bot.callbackQuery(/^project:design:(\\d+)$/');
  const end = source.indexOf('bot.callbackQuery(/^project:design:review:', start);
  const handler = source.slice(start, end);

  assert.notEqual(start, -1);
  assert.match(handler, /Number\(analysisJob\.spec_version\) !== Number\(project\.spec_version\)/);
  assert.match(handler, /analysisJob\.analysis\.readiness !== 'ready_for_design'/);
  assert.match(handler, /requireApprovedCustomBuildPlan\(analysisJob\.analysis\.orchestrationPlan/);
  assert.match(handler, /createProjectAiJob/);
  assert.doesNotMatch(handler, /startProjectAiJobAttempt/);
  assert.doesNotMatch(handler, /designProject\s*\(/);
});

test('clarification callback is admin-only and tied to the current spec and saved analyst result', () => {
  const source = read('telegram-master.js');
  const start = source.indexOf('bot.callbackQuery(/^project:clarify:');
  const end = source.indexOf('bot.callbackQuery(/^project:design:', start);
  const handler = source.slice(start, end);

  assert.notEqual(start, -1);
  assert.match(handler, /if \(!isAdmin\(ctx\)\)/);
  assert.match(handler, /project\.spec_version\) !== specVersion/);
  assert.match(handler, /analysisJob\.analysis\?\.structured\?\.blockingQuestions/);
  assert.match(handler, /sendProjectClarificationToClient/);
});

test('worker process runs the project AI worker and stops it with the platform worker', () => {
  const source = read('worker.js');
  assert.match(source, /createProjectAnalysisWorker/);
  assert.match(source, /Promise\.all\(\[\s*worker\.start\(\),\s*projectAnalysisWorker\.start\(\),\s*productEngineWorkerSupervisor\.start\(\)\s*\]\)/);
  assert.match(source, /Promise\.all\(\[\s*worker\.stop\(\),\s*projectAnalysisWorker\.stop\(\),\s*productEngineWorkerSupervisor\.stop\(\)\s*\]\)/);
});

test('production worker injects the shared product-engine runtime capability adapter into ANALYST', () => {
  const source = read('worker.js');
  assert.match(source, /capabilityAdapter:\s*productEngineTelegramRuntime\.service\.capabilityAdapter/);
});

test('direct master pipeline passes the shared capability adapter into post-approval analysis', () => {
  const source = read('telegram-master.js');
  assert.match(source, /capabilityAdapter:\s*manualOperationsService\?\.capabilityAdapter\s*\|\|\s*null/);
});

test('project AI worker fences heartbeat, completion, and failure to the latest attempt', () => {
  const source = read('project-ai-worker.js');
  assert.match(source, /newer\.id > a\.id/);
  assert.match(source, /String\(latest\.id\) !== String\(job\.attempt_id\)/);
  assert.match(source, /Number\(latest\.retry_cycle\) !== Number\(job\.retry_cycle\)/);
});
