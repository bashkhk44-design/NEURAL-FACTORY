'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateBuildDesignContract, validateBundle } = require('../ai-builder');
const { collectDesignElements } = require('../build-design-map');

function fixture() {
  const designArtifact = {
    schemaVersion: 1,
    specVersion: 2,
    sourceFingerprint: 'd'.repeat(64),
    sourceRequirements: [{ id: 'SPEC_FEATURES' }],
    flows: [{
      id: 'main_flow',
      requirementRefs: ['SPEC_FEATURES'],
      steps: [{ id: 'step_one', requirementRefs: ['SPEC_FEATURES'] }]
    }],
    states: [{ id: 'start', requirementRefs: ['SPEC_FEATURES'] }],
    transitions: [],
    messages: [],
    buttons: [],
    errorStates: [],
    acceptanceTests: [{ id: 'acceptance_one', requirementRefs: ['SPEC_FEATURES'] }]
  };
  const files = [
    { path: 'package.json', content: '{}' },
    { path: 'src/index.js', content: 'module.exports = true;' },
    { path: 'test/acceptance.test.js', content: "const test = require('node:test');\ntest('[BOSS_ACCEPTANCE:acceptance_one] scenario', () => {});\n" }
  ];
  const mappings = collectDesignElements(designArtifact).map(item => ({
    ...item,
    filePaths: item.designType === 'acceptanceTest'
      ? ['src/index.js', 'test/acceptance.test.js']
      : ['src/index.js'],
    ...(item.designType === 'acceptanceTest'
      ? { testCases: [{
          filePath: 'test/acceptance.test.js',
          testName: '[BOSS_ACCEPTANCE:' + item.designId + '] scenario'
        }] }
      : {})
  }));
  files.push({
    path: 'boss-design-map.json',
    content: JSON.stringify({
      schemaVersion: 1,
      specVersion: 2,
      sourceFingerprint: designArtifact.sourceFingerprint,
      mappings
    })
  });
  return { designArtifact, bundle: { files } };
}

test('AI Builder accepts a complete bundle mapped to the approved design', () => {
  const input = fixture();
  const result = validateBuildDesignContract(input);
  assert.equal(result.passed, true);
  assert.equal(result.mappedElements, 4);
});

test('AI Builder rejects a bundle without its design map', () => {
  const input = fixture();
  input.bundle.files = input.bundle.files.filter(file => file.path !== 'boss-design-map.json');
  assert.throws(() => validateBuildDesignContract(input), /boss-design-map.json/);
});

test('AI Builder rejects design maps copied from a different spec version', () => {
  const input = fixture();
  const mapFile = input.bundle.files.find(file => file.path === 'boss-design-map.json');
  const map = JSON.parse(mapFile.content);
  map.specVersion = 1;
  mapFile.content = JSON.stringify(map);
  assert.throws(() => validateBuildDesignContract(input), /لا يطابق التصميم المعتمد/);
});

test('AI Builder rejects root and nested environment secret files', () => {
  for (const path of [
    '.env',
    '.env.local',
    '.env.production',
    '.env-platform',
    '.envrc',
    'config/.env',
    'config/.env.local'
  ]) {
    assert.throws(
      () => validateBundle({
        files: [
          { path: 'package.json', content: '{}' },
          { path, content: 'SECRET=value' }
        ]
      }),
      /تم رفض مسار ملف حساس/
    );
  }
});

test('AI Builder still accepts ordinary source and documentation files', () => {
  const result = validateBundle({
    files: [
      { path: 'package.json', content: '{}' },
      { path: 'src/index.js', content: 'module.exports = true;' },
      { path: 'docs/setup.md', content: 'Setup instructions' }
    ]
  });
  assert.equal(result.files.length, 3);
});


test('AI BUILDER rejects secret-bearing generated files and preserves clean source bytes', async () => {
  const { buildProject } = require('../ai-builder');
  const { buildDesignSourceRequirements } = require('../design-artifact');
  const secret = 'sk_test_12345678901234567890';
  const project = {
    project_id: 73,
    project_name: 'متجر',
    business_type: 'store',
    spec_version: 2,
    spec: { description: 'متجر apiKey=' + secret }
  };
  const source = buildDesignSourceRequirements(project.spec, project.spec_version);
  const ref = source.requirements[0].id;
  const artifact = {
    schemaVersion: 1,
    specVersion: 2,
    sourceFingerprint: source.sourceFingerprint,
    sourceRequirements: source.requirements,
    flows: [{ id: 'main_flow', title: 'الرئيسية', goal: 'عرض المتجر', requirementRefs: [ref],
      steps: [{ id: 'show_store', actor: 'البوت', action: 'عرض المتجر', response: 'ظهور المتجر', requirementRefs: [ref] }] }],
    states: [{ id: 'start', name: 'البداية', description: 'بدء المحادثة', requirementRefs: [ref] }],
    transitions: [],
    messages: [],
    buttons: [],
    errorStates: [],
    acceptanceTests: [{ id: 'store_visible', scenario: 'فتح المتجر', expected: 'يظهر المتجر', requirementRefs: [ref] }],
    requiredComponents: ['telegram_bot', 'website', 'database'],
    projectArchitecture: {
      hostingPlacement: 'split',
      componentHosts: [
        { component: 'telegram_bot', placement: 'factory' },
        { component: 'website', placement: 'customer' },
        { component: 'database', placement: 'customer' }
      ],
      accountOwner: 'customer', dataOwner: 'customer', secretsOwner: 'customer',
      operationsOwner: 'factory operations', supportOwner: 'factory support',
      monitoringOwner: 'factory monitoring', backupOwner: 'customer backup',
      rollbackOwner: 'customer', adminSurface: 'telegram_only',
      adminReason: 'Telegram is sufficient.'
    },
    openQuestions: []
  };
  const { normalizeDesignArtifact } = require('../design-artifact');
  const approved = normalizeDesignArtifact(artifact, source);
  const { collectDesignElements } = require('../build-design-map');
  const mappings = collectDesignElements(approved).map(item => ({
    ...item,
    filePaths: item.designType === 'acceptanceTest'
      ? ['src/index.js', 'test/acceptance.test.js']
      : ['src/index.js'],
    ...(item.designType === 'acceptanceTest' ? {
      testCases: [{ filePath: 'test/acceptance.test.js', testName: '[BOSS_ACCEPTANCE:' + item.designId + '] scenario' }]
    } : {})
  }));
  let captured;
  const generatedFiles = [
    { path: 'package.json', content: '{"name":"sample","version":"1.0.0"}' },
    { path: 'src/index.js', content: 'module.exports = "' + secret + '";' },
    { path: 'test/acceptance.test.js', content: "const test = require('node:test'); test('[BOSS_ACCEPTANCE:store_visible] scenario', () => {});" },
    { path: 'boss-design-map.json', content: JSON.stringify({
      schemaVersion: 1, specVersion: 2, sourceFingerprint: approved.sourceFingerprint, mappings
    }) }
  ];
  await assert.rejects(
    () => buildProject({
      project,
      analysis: { text: 'analysis ' + secret },
      design: { text: 'design ' + secret, artifact: approved },
      generateTextImpl: async request => {
        captured = JSON.parse(request.input);
        return { text: JSON.stringify({ summary: secret, notes: [], files: generatedFiles }), provider: 'test-provider', model: 'test-model' };
      }
    }),
    error => {
      assert.match(error.message, /generated file contains credential-like content; bundle rejected/);
      assert.doesNotMatch(error.message, /sk_test_12345678901234567890/);
      return true;
    }
  );
  assert.doesNotMatch(JSON.stringify(captured), /sk_test_12345678901234567890/);
  assert.match(captured.project.specification.description, /REDACTED/);

  // A clean generated source file must pass through unchanged; only metadata is redacted.
  generatedFiles[1].content = 'module.exports = "safe";';
  const cleanResult = await buildProject({
    project,
    analysis: { text: 'analysis ' + secret },
    design: { text: 'design ' + secret, artifact: approved },
    generateTextImpl: async request => {
      captured = JSON.parse(request.input);
      return { text: JSON.stringify({ summary: secret, notes: [], files: generatedFiles }), provider: 'test-provider', model: 'test-model' };
    }
  });
  assert.equal(cleanResult.files.find(file => file.path === 'src/index.js').content, 'module.exports = "safe";');
  assert.doesNotMatch(JSON.stringify(cleanResult), /sk_test_12345678901234567890/);
});


test('AI BUILDER preserves ordinary token identifiers in generated source files', async () => {
  const { buildProject } = require('../ai-builder');
  const { buildDesignSourceRequirements, normalizeDesignArtifact } = require('../design-artifact');
  const project = { project_id: 74, project_name: 'sample', business_type: 'other', spec_version: 2, spec: { description: 'sample project' } };
  const source = buildDesignSourceRequirements(project.spec, project.spec_version);
  const ref = source.requirements[0].id;
  const artifact = normalizeDesignArtifact({
    schemaVersion: 1, specVersion: 2, sourceFingerprint: source.sourceFingerprint,
    sourceRequirements: source.requirements,
    flows: [{ id: 'main_flow', title: 'Main flow', goal: 'Show sample', requirementRefs: [ref], steps: [{ id: 'step_one', actor: 'user', action: 'open', response: 'shown', requirementRefs: [ref] }] }],
    states: [{ id: 'start', name: 'Start', description: 'Initial state', requirementRefs: [ref] }], transitions: [], messages: [], buttons: [], errorStates: [],
    acceptanceTests: [{ id: 'acceptance_one', scenario: 'Sample flow works', expected: 'Sample response is shown', requirementRefs: [ref] }],
    openQuestions: [],
    requiredComponents: ['telegram_bot'],
    projectArchitecture: {
      hostingPlacement: 'factory',
      componentHosts: [{ component: 'telegram_bot', placement: 'factory' }],
      accountOwner: 'factory', dataOwner: 'factory', secretsOwner: 'factory',
      operationsOwner: 'factory', supportOwner: 'factory', monitoringOwner: 'factory',
      backupOwner: 'factory', rollbackOwner: 'factory', adminSurface: 'telegram_only',
      adminReason: 'Test fixture'
    }
  }, source);
  const { collectDesignElements } = require('../build-design-map');
  const mappings = collectDesignElements(artifact).map(item => ({
    ...item, filePaths: item.designType === 'acceptanceTest' ? ['src/index.js', 'test/acceptance.test.js'] : ['src/index.js'],
    ...(item.designType === 'acceptanceTest' ? { testCases: [{ filePath: 'test/acceptance.test.js', testName: '[BOSS_ACCEPTANCE:acceptance_one] scenario' }] } : {})
  }));
  const sourceCode = 'const token = "page-2";\\nmodule.exports = token;';
  const files = [
    { path: 'package.json', content: '{"name":"sample","version":"1.0.0"}' },
    { path: 'src/index.js', content: sourceCode },
    { path: 'test/acceptance.test.js', content: "const test = require('node:test'); test('[BOSS_ACCEPTANCE:acceptance_one] scenario', () => {});" },
    { path: 'boss-design-map.json', content: JSON.stringify({ schemaVersion: 1, specVersion: 2, sourceFingerprint: artifact.sourceFingerprint, mappings }) }
  ];
  const result = await buildProject({ project, analysis: { text: 'analysis' }, design: { text: 'design', artifact },
    generateTextImpl: async () => ({ text: JSON.stringify({ summary: 'safe', notes: [], files }), provider: 'test', model: 'test' }) });
  assert.equal(result.files.find(file => file.path === 'src/index.js').content, sourceCode);
});
