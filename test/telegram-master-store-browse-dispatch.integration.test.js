'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('master Telegram pipeline callback dispatches only the approved native Store browse capability', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { Bot, Keyboard, InlineKeyboard } = require('grammy');
  const { pool } = require('../db');
  const { isPrivateAdmin } = require('../telegram-admin-auth');
  const { createProductEngineService } = require('../product-engine-service');
  const { createProductEngineTelegramAuthorizers } = require('../product-engine-telegram-authorizers');
  const { createProductEngineManualOperationsTelegram } = require('../product-engine-manual-operations-telegram');
  const { createMediaOwnerTelegram } = require('../product-engine-media-owner-telegram');
  const { createProductEngineTelegramRuntime } = require('../product-engine-telegram-runtime');
  const { createProductEngineCustomApprovalTelegram } = require('../product-engine-custom-approval-telegram');
  const { createOrchestrationSpecFingerprint } = require('../approved-orchestration-plan');
  const { createCapabilityProfile, addCapability, approveCapabilityProfile } = require('../project-capabilities');
  const { createMasterRuntime } = require('../telegram-master');
  const Module = require('node:module');
  const path = require('node:path');

  // Exercise real pipeline control flow while isolating AI and approval boundaries.
  // Telegram, Store dispatch, catalog, and PostgreSQL remain real.
  const pipelineStubs = {
    './project-db': {
      createProjectAiJob: async () => ({ id: 91, status: 'queued' }),
      getLatestCompletedProjectAiJob: async ({ jobType }) => jobType === 'design'
        ? { id: 31, spec_version: 1, analysis: { artifact: { specVersion: 1, sourceFingerprint: 'a'.repeat(64) } } }
        : null,
      getProjectApprovalState: async () => ({ construction_points_approved: true, design_approved: true }),
      startProjectAiJobAttempt: async () => ({ id: 92, attempt_no: 1 }),
      completeProjectAiJobAttempt: async () => true,
      failProjectAiJobAttempt: async () => true,
      acquireProjectPipelineLock: async () => ({ id: 'master-store-browse-lock' }),
      releaseProjectPipelineLock: async () => true,
      getProjectSecretNames: async () => []
    },
    './project-customer-estimates': { getProjectCustomerExecutionAuthorization: async () => ({ id: 71 }) },
    './gemini-analyst': {
      analyzeProject: async ({ project }) => ({
        summary: 'integration analysis',
        orchestrationPlan: {
          mode: 'dry_run', route: 'ready_product_capabilities', approvalState: 'customer_approved',
          requiresCustomerApproval: false, dispatchAllowed: false, sideEffects: [], missingRequirements: [],
          readyCapabilities: ['product.store.browse_products'], blockedCapabilities: [],
          unknownCandidates: [], requiresCapabilityBuild: false,
          sourceFingerprint: createOrchestrationSpecFingerprint(project.spec)
        }
      })
    },
    './ai-builder': { buildProject: async () => { throw new Error('AI BUILDER must not run'); } },
    './ai-tester': { testProjectBundle: async () => { throw new Error('AI TESTER must not run'); } },
    './ai-fixer': { fixProject: async () => { throw new Error('AI FIXER must not run'); }, canAttemptFix: () => false },
    './ai-deployer': { prepareDeployment: async () => { throw new Error('deployment must not run'); } },
    './project-release': {
      buildReleaseReport: () => { throw new Error('release must not run'); },
      createReleaseCandidate: async () => { throw new Error('release must not run'); }
    }
  };
  const pipelinePath = path.resolve(__dirname, '../project-pipeline.js');
  const previousPipelineCache = require.cache[pipelinePath];
  const originalModuleLoad = Module._load;
  let runRealProjectPipeline;
  delete require.cache[pipelinePath];
  Module._load = function(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(pipelineStubs, request)) return pipelineStubs[request];
    return originalModuleLoad.call(this, request, parent, isMain);
  };
  try {
    ({ runProjectPipeline: runRealProjectPipeline } = require('../project-pipeline'));
  } finally {
    Module._load = originalModuleLoad;
    delete require.cache[pipelinePath];
    if (previousPipelineCache) require.cache[pipelinePath] = previousPipelineCache;
  }

  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const ownerTelegramUserId = String(700000000000 + Math.floor(Math.random() * 90000000000));
  const adminTelegramUserId = String(800000000000 + Math.floor(Math.random() * 90000000000));
  let clientId;
  let projectId;
  let authorizationGranted = false;
  let pipelineCalls = 0;
  const replies = [];

  const dependencies = {
    Bot,
    Keyboard,
    InlineKeyboard,
    isPrivateAdmin,
    pool,
    createProductEngineService,
    createProductEngineTelegramAuthorizers,
    createProductEngineManualOperationsTelegram,
    createMediaOwnerTelegram,
    createProductEngineTelegramRuntime,
    createProductEngineCustomApprovalTelegram,
    getProjectCustomerExecutionAuthorization: async input => {
      assert.equal(String(input.projectId), String(projectId));
      assert.equal(String(input.adminTelegramId), adminTelegramUserId);
      return authorizationGranted ? { authorized: true } : null;
    },
    runProjectPipeline: async input => {
      pipelineCalls += 1;
      assert.equal(String(input.project.project_id), String(projectId));
      assert.equal(String(input.adminTelegramId), adminTelegramUserId);
      return runRealProjectPipeline(input);
    }
  };

  const runtime = createMasterRuntime({
    token: '123456:TEST_ONLY_MASTER_PIPELINE_TOKEN',
    adminId: adminTelegramUserId,
    dependencies,
    env: {},
    createBot: token => {
      const bot = new Bot(token, {
        botInfo: {
          id: 123456,
          is_bot: true,
          first_name: 'Master Pipeline Integration',
          username: 'master_pipeline_integration_bot'
        }
      });
      bot.api.config.use(async (_previous, method, payload) => {
        if (method === 'answerCallbackQuery') {
          return { ok: true, result: true };
        }
        if (method !== 'sendMessage') {
          throw new Error('Unexpected Telegram API method in master pipeline integration test: ' + method);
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
      return bot;
    }
  });

  function callbackUpdate(updateId, fromId) {
    return {
      update_id: updateId,
      callback_query: {
        id: 'master-pipeline-' + updateId,
        from: { id: Number(fromId), is_bot: false, first_name: 'Integration' },
        chat_instance: 'master-pipeline-integration',
        message: {
          message_id: updateId,
          date: 1,
          chat: { id: Number(fromId), type: 'private' },
          text: 'Run approved project pipeline'
        },
        data: 'project:pipeline:' + projectId
      }
    };
  }

  try {
    pool.options.ssl = false;
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [ownerTelegramUserId, 'Master pipeline integration']
    );
    clientId = client.rows[0].id;

    const project = await pool.query(
      "INSERT INTO client_projects (client_id, name, business_type, status) VALUES ($1, $2, 'store', 'spec_approved') RETURNING id",
      [clientId, 'Master pipeline integration ' + suffix]
    );
    projectId = project.rows[0].id;

    await pool.query(
      `INSERT INTO project_specs (project_id, version, spec, status, approved_at)
       VALUES ($1, 1, '{"requirements":["browse products"],"orchestrationAnalysis":{"requestedCapabilityKeys":["product.store.browse_products"]}}'::jsonb, 'approved', NOW())`,
      [projectId]
    );

    const profile = await createCapabilityProfile({
      projectId,
      specVersion: 1,
      productKey: 'store',
      productVersion: 1
    });
    await addCapability({
      profileId: profile.id,
      capabilityKey: 'browse_products',
      capabilityVersion: 1,
      configuration: {}
    });
    await approveCapabilityProfile(profile.id, 'master-pipeline-integration');

    await pool.query(
      `INSERT INTO store_products
        (project_id, client_id, product_code, title, description, price_minor, currency, available_quantity)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [projectId, clientId, 'master_' + suffix, 'Master pipeline product', 'Integration fixture', 2500, 'TRY', 4]
    );

    await runtime.bot.handleUpdate(callbackUpdate(941000001, adminTelegramUserId));
    assert.equal(pipelineCalls, 0, 'pipeline must not start without the separate customer execution authorization');
    assert.match(replies.at(-1), /ننتظر موافقة العميل/);

    authorizationGranted = true;
    await runtime.bot.handleUpdate(callbackUpdate(941000002, adminTelegramUserId));
    assert.equal(pipelineCalls, 1);
    assert.match(replies.at(-1), /تم تنفيذ قدرة عرض منتجات المتجر/);
    assert.match(replies.at(-1), /Master pipeline product/);
    assert.match(replies.at(-1), /عدد المنتجات المعادة: 1/);
    assert.match(replies.at(-1), /لم يبدأ بناء مخصص ولم يتم النشر/);

    const replyCount = replies.length;
    await runtime.bot.handleUpdate(callbackUpdate(941000003, ownerTelegramUserId));
    assert.equal(pipelineCalls, 1, 'non-admin callbacks must not reach the pipeline');
    assert.equal(replies.length, replyCount, 'unauthorized callbacks must not send a project result');
  } finally {
    if (projectId) {
      await pool.query(
        'DELETE FROM store_products WHERE project_id = $1 AND product_code = $2',
        [projectId, 'master_' + suffix]
      );
      // Approved capability profiles and their specifications are immutable audit records.
      // Keep the owning project/client rows in the disposable CI database.
    }
  }
});
