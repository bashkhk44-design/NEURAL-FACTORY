'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { createOrchestrationSpecFingerprint } = require('../approved-orchestration-plan');

function loadPipeline(overrides = {}) {
  const state = {
    calls: [],
    jobs: [],
    lockReleased: 0,
    releaseCreated: 0,
    deploymentPrepared: 0,
    buildInput: null,
    testInput: null,
    fixInput: null,
    analysisOptions: null,
    ...overrides.state
  };
  const designJob = overrides.designJob === undefined ? {
    id: 31,
    spec_version: 3,
    analysis: {
      text: 'approved design document',
      artifact: {
        specVersion: 3,
        sourceFingerprint: 'a'.repeat(64)
      }
    }
  } : overrides.designJob;
  const approvals = overrides.approvals || {
    construction_points_approved: true,
    design_approved: true
  };

  const stubs = {
    './project-db': {
      createProjectAiJob: async ({ jobType }) => {
        state.calls.push('create-job:' + jobType);
        return { id: state.jobs.length + 1, status: 'queued' };
      },
      getLatestCompletedProjectAiJob: async ({ jobType }) => {
        state.calls.push('latest-job:' + jobType);
        if (jobType === 'design') return designJob;
        return null;
      },
      getProjectApprovalState: async () => {
        state.calls.push('get-approvals');
        return approvals;
      },
      startProjectAiJobAttempt: async (_id, options) => {
        state.calls.push('start-attempt');
        return { id: state.jobs.length + 1, attempt_no: 1, options };
      },
      completeProjectAiJobAttempt: async () => {
        state.calls.push('complete-attempt');
        return true;
      },
      failProjectAiJobAttempt: async (_attemptId, _jobId, reason) => {
        state.calls.push('fail-attempt');
        state.failureReason = reason;
        return true;
      },
      acquireProjectPipelineLock: async () => {
        state.calls.push('acquire-lock');
        return overrides.lock === undefined ? { id: 'lock-1' } : overrides.lock;
      },
      releaseProjectPipelineLock: async () => {
        state.calls.push('release-lock');
        state.lockReleased++;
      },
      getProjectSecretNames: async () => []
    },
    './project-customer-estimates': {
      getProjectCustomerExecutionAuthorization: async () => {
        state.calls.push('get-customer-execution-authorization');
        return overrides.customerAuthorization === undefined ? { id: 71 } : overrides.customerAuthorization;
      }
    },
    './gemini-analyst': {
      analyzeProject: async options => {
        state.analysisOptions = options;
        state.calls.push('analysis');
        if (overrides.analysisError) throw overrides.analysisError;
        const result = overrides.analysisResult || { summary: 'analysis-ok', orchestrationPlan: validOrchestrationPlan() };
        return { ...result, orchestrationPlan: result.orchestrationPlan
          ? {
              ...result.orchestrationPlan,
              sourceFingerprint: result.orchestrationPlan.sourceFingerprint ||
                createOrchestrationSpecFingerprint(options.project.spec)
            }
          : null };
      }
    },
    './ai-builder': {
      buildProject: async input => {
        state.calls.push('build');
        state.buildInput = input;
        if (overrides.buildError) throw overrides.buildError;
        return { files: [{ path: 'index.js', content: 'ok' }] };
      }
    },
    './ai-tester': {
      testProjectBundle: async input => {
        state.calls.push('test');
        state.testInput = input;
        return overrides.testResult || { passed: true, sandbox: { executionStatus: 'completed' } };
      }
    },
    './ai-fixer': {
      fixProject: async input => {
        state.calls.push('fix');
        state.fixInput = input;
        return overrides.fixResult || { passed: false, bundle: null, testResult: { passed: false } };
      },
      canAttemptFix: overrides.canAttemptFix || (() => false)
    },
    './ai-deployer': {
      prepareDeployment: async () => {
        state.calls.push('prepare-deployment');
        state.deploymentPrepared++;
        return { ready: false, checks: [] };
      }
    },
    './project-release': {
      buildReleaseReport: () => {
        state.calls.push('build-release-report');
        return { report: true };
      },
      createReleaseCandidate: async () => {
        state.calls.push('create-release');
        state.releaseCreated++;
        return { id: 99, status: 'awaiting_customer' };
      }
    }
  };

  const target = path.resolve(__dirname, '../project-pipeline.js');
  const previousCached = require.cache[target];
  delete require.cache[target];
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  let pipeline;
  try {
    pipeline = require(target);
  } finally {
    Module._load = originalLoad;
    delete require.cache[target];
    if (previousCached) require.cache[target] = previousCached;
  }
  state.designJob = designJob;
  return { ...pipeline, state };
}

function validProject(overrides = {}) {
  return {
    project_id: 7,
    spec_version: 3,
    spec: { description: 'Test project' },
    telegram_user_id: '123456',
    ...overrides
  };
}

function validOrchestrationPlan(overrides = {}) {
  return {
    mode: 'dry_run',
    route: 'existing_custom_project_pipeline',
    approvalState: 'customer_approved',
    requiresCustomerApproval: false,
    dispatchAllowed: false,
    sideEffects: [],
    missingRequirements: [],
    ...overrides
  };
}

test('pipeline refuses to start without a completed design for the current specification', async () => {
  const { runProjectPipeline, state } = loadPipeline({ designJob: null });
  await assert.rejects(
    runProjectPipeline({ project: validProject(), adminTelegramId: '123' }),
    /يجب إكمال تصميم المشروع الحالي/
  );
  assert.equal(state.calls.includes('acquire-lock'), false);
  assert.equal(state.calls.includes('analysis'), false);
});

test('pipeline refuses a design generated for an older specification version', async () => {
  const { runProjectPipeline, state } = loadPipeline({
    designJob: { id: 31, spec_version: 2, analysis: { artifact: { specVersion: 2, sourceFingerprint: 'b'.repeat(64) } } }
  });
  await assert.rejects(
    runProjectPipeline({ project: validProject(), adminTelegramId: '123' }),
    /يجب إكمال تصميم المشروع الحالي/
  );
  assert.equal(state.calls.includes('acquire-lock'), false);
});

test('pipeline refuses to acquire its execution lock until both manager approvals exist', async () => {
  const { runProjectPipeline, state } = loadPipeline({
    approvals: { construction_points_approved: true, design_approved: false }
  });
  await assert.rejects(
    runProjectPipeline({ project: validProject(), adminTelegramId: '123' }),
    /التنفيذ محظور حتى اعتماد نقاط البناء ووثيقة التصميم/
  );
  assert.equal(state.calls.includes('acquire-lock'), false);
  assert.equal(state.calls.includes('analysis'), false);
});

test('pipeline refuses to start without customer budget approval and separate execution authorization', async () => {
  const { runProjectPipeline, state } = loadPipeline({ customerAuthorization: null });
  await assert.rejects(
    runProjectPipeline({ project: validProject(), adminTelegramId: '123' }),
    /موافقة العميل على التقدير ثم يمنح تفويضاً مستقلاً/
  );
  assert.equal(state.calls.includes('acquire-lock'), false);
  assert.equal(state.calls.includes('analysis'), false);
  assert.equal(state.calls.includes('build'), false);
});

test('orchestrator input without a usable plan fails closed before AI BUILDER', async () => {
  const { runProjectPipeline, state } = loadPipeline({
    analysisResult: { summary: 'analysis-ok', orchestrationPlan: null }
  });
  const result = await runProjectPipeline({
    project: validProject({
      spec: {
        description: 'Test project',
        orchestrationAnalysis: { requestedCapabilityKeys: ['product.custom_ai.generate_report'] }
      }
    }),
    adminTelegramId: '123'
  });

  assert.equal(result.completed, false);
  assert.equal(result.stage, 'orchestration_safety_gate');
  assert.equal(state.calls.includes('build'), false);
  assert.equal(state.deploymentPrepared, 0);
  assert.equal(state.releaseCreated, 0);
  assert.equal(state.lockReleased, 1);
});

test('pipeline fails closed when central plan is absent even if legacy spec has no routing metadata', async () => {
  const { runProjectPipeline, state } = loadPipeline({
    analysisResult: { summary: 'analysis-ok' }
  });

  await assert.rejects(
    runProjectPipeline({ project: validProject(), adminTelegramId: '123' }),
    error => error.code === 'ORCHESTRATION_PLAN_REQUIRED'
  );
  assert.equal(state.calls.includes('build'), false);
  assert.equal(state.deploymentPrepared, 0);
  assert.equal(state.releaseCreated, 0);
  assert.equal(state.lockReleased, 1);
});

test('orchestrator requirements route stops before AI BUILDER', async () => {
  const { runProjectPipeline, state } = loadPipeline({
    analysisResult: {
      summary: 'analysis-ok',
      orchestrationPlan: validOrchestrationPlan({
        route: 'collect_requirements',
        missingRequirements: ['طريقة إدارة الطلبات']
      })
    }
  });
  const result = await runProjectPipeline({
    project: validProject({
      spec: {
        description: 'Test project',
        orchestrationAnalysis: { missingRequirements: ['طريقة إدارة الطلبات'] }
      }
    }),
    adminTelegramId: '123'
  });

  assert.equal(result.completed, false);
  assert.equal(result.stage, 'requirements');
  assert.equal(state.calls.includes('build'), false);
  assert.equal(state.deploymentPrepared, 0);
  assert.equal(state.releaseCreated, 0);
  assert.equal(state.lockReleased, 1);
});

test('orchestrator ready-capabilities route does not fall through to custom AI build', async () => {
  const { runProjectPipeline, state } = loadPipeline({
    analysisResult: {
      summary: 'analysis-ok',
      orchestrationPlan: validOrchestrationPlan({
        route: 'ready_product_capabilities'
      })
    }
  });
  const result = await runProjectPipeline({
    project: validProject({
      spec: {
        description: 'Test project',
        orchestrationAnalysis: { requestedCapabilityKeys: ['product.store.browse_products'] }
      }
    }),
    adminTelegramId: '123'
  });

  assert.equal(result.completed, false);
  assert.equal(result.stage, 'capability_dispatch');
  assert.equal(state.calls.includes('build'), false);
  assert.equal(state.deploymentPrepared, 0);
  assert.equal(state.releaseCreated, 0);
  assert.equal(state.lockReleased, 1);
});

test('orchestrator rejects plans that claim dispatch or side effects', async () => {
  const { runProjectPipeline, state } = loadPipeline({
    analysisResult: {
      summary: 'analysis-ok',
      orchestrationPlan: validOrchestrationPlan({
        dispatchAllowed: true,
        sideEffects: ['provider_call']
      })
    }
  });
  const result = await runProjectPipeline({
    project: validProject({
      spec: {
        description: 'Test project',
        orchestrationAnalysis: { requestedCapabilityKeys: ['product.custom_ai.generate_report'] }
      }
    }),
    adminTelegramId: '123'
  });

  assert.equal(result.completed, false);
  assert.equal(result.stage, 'orchestration_safety_gate');
  assert.equal(state.calls.includes('build'), false);
  assert.equal(state.deploymentPrepared, 0);
  assert.equal(state.releaseCreated, 0);
  assert.equal(state.lockReleased, 1);
});

test('ready store browse capability dispatches through the injected engine boundary after approvals', async () => {
  const dispatches = [];
  const { runProjectPipeline, state } = loadPipeline({
    analysisResult: {
      summary: 'analysis-ok',
      orchestrationPlan: validOrchestrationPlan({
        route: 'ready_product_capabilities',
        readyCapabilities: ['product.store.browse_products'],
        blockedCapabilities: [],
        unknownCandidates: [],
        requiresCapabilityBuild: false
      })
    }
  });
  const result = await runProjectPipeline({
    project: validProject({
      spec: {
        description: 'Test project',
        orchestrationAnalysis: { requestedCapabilityKeys: ['product.store.browse_products'] }
      }
    }),
    adminTelegramId: '123',
    dispatchCapability: async input => {
      dispatches.push(input);
      return [{ productId: 'p1', title: 'Test product' }];
    }
  });
  assert.equal(result.completed, false);
  assert.equal(result.capabilityDispatchCompleted, true);
  assert.equal(result.stage, 'capability_dispatch');
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].capabilityKey, 'product.store.browse_products');
  assert.equal(dispatches[0].project.project_id, 7);
  assert.equal(result.capabilityResults[0].result[0].title, 'Test product');
  assert.equal(state.calls.includes('build'), false);
  assert.equal(state.deploymentPrepared, 0);
  assert.equal(state.releaseCreated, 0);
  assert.equal(state.lockReleased, 1);
});

test('orchestrator custom-build route may continue through the approved AI pipeline', async () => {
  const { runProjectPipeline, state } = loadPipeline({
    analysisResult: {
      summary: 'analysis-ok',
      orchestrationPlan: validOrchestrationPlan()
    }
  });
  const result = await runProjectPipeline({
    project: validProject({
      spec: {
        description: 'Test project',
        orchestrationAnalysis: { requiresCustomBuild: true }
      }
    }),
    adminTelegramId: '123'
  });

  assert.equal(result.completed, true);
  assert.equal(state.calls.includes('build'), true);
  assert.equal(state.releaseCreated, 1);
  assert.equal(state.lockReleased, 1);
});

test('pipeline builds, tests, prepares a non-deployed release and always releases its lock', async () => {
  const { runProjectPipeline, state } = loadPipeline();
  const result = await runProjectPipeline({
    project: validProject(),
    adminTelegramId: '123',
    onProgress: async () => {}
  });

  assert.equal(result.completed, true);
  assert.equal(result.deployed, false);
  assert.equal(result.releaseCandidate.id, 99);
  assert.equal(state.buildInput.project.project_id, 7);
  assert.equal(state.buildInput.design, state.designJob?.analysis);
  assert.equal(state.buildInput.design.artifact.specVersion, 3);
  assert.equal(state.buildInput.design.artifact.sourceFingerprint, 'a'.repeat(64));
  assert.equal(state.testInput.designArtifact, state.buildInput.design.artifact);
  assert.equal(state.testInput.bundle, result.build);
  assert.deepEqual(
    state.calls.filter(call => ['analysis', 'build', 'test', 'prepare-deployment', 'create-release'].includes(call)),
    ['analysis', 'build', 'test', 'prepare-deployment', 'create-release']
  );
  assert.equal(state.deploymentPrepared, 1);
  assert.equal(state.releaseCreated, 1);
  assert.equal(state.lockReleased, 1);
});

test('pipeline forwards the live capability adapter into post-approval analysis', async () => {
  const { runProjectPipeline, state } = loadPipeline();
  const capabilityAdapter = { listCapabilities: () => [], planSelection: () => ({ selected: [], blocked: [], unknown: [] }) };
  await runProjectPipeline({
    project: validProject({ spec: { description: 'Test project', orchestrationAnalysis: { requestedCapabilityKeys: ['product.store.browse_products'] } } }),
    adminTelegramId: '123',
    capabilityAdapter
  });
  assert.equal(state.analysisOptions.orchestrationOptions.capabilityAdapter, capabilityAdapter);
});

test('pipeline does not prepare deployment or create a release when sandbox tests fail', async () => {
  const { runProjectPipeline, state } = loadPipeline({
    testResult: { passed: false, sandbox: { executionStatus: 'completed' } }
  });
  const result = await runProjectPipeline({
    project: validProject(),
    adminTelegramId: '123'
  });

  assert.equal(result.completed, false);
  assert.equal(result.stage, 'testing');
  assert.equal(state.deploymentPrepared, 0);
  assert.equal(state.releaseCreated, 0);
  assert.equal(state.lockReleased, 1);
  assert.equal(state.calls.includes('prepare-deployment'), false);
});

test('pipeline invokes fixer only for completed repairable sandbox failures and keeps the approved design artifact', async () => {
  const failingTest = {
    passed: false,
    sandbox: { status: 'failed', executionStatus: 'completed', repairable: true },
    checks: [{ name: 'runtime-tests', passed: false }]
  };
  const fixedBundle = { files: [{ path: 'index.js', content: 'fixed' }] };
  const fixTest = {
    passed: false,
    sandbox: { status: 'failed', executionStatus: 'completed', repairable: true },
    checks: [{ name: 'runtime-tests', passed: false }],
    designFingerprint: 'a'.repeat(64)
  };
  const { runProjectPipeline, state } = loadPipeline({
    testResult: failingTest,
    canAttemptFix: result => result?.passed !== true &&
      result?.sandbox?.executionStatus === 'completed' &&
      result?.sandbox?.repairable === true,
    fixResult: {
      passed: false,
      bundle: fixedBundle,
      testResult: fixTest
    }
  });
  const result = await runProjectPipeline({
    project: validProject(),
    adminTelegramId: '123'
  });

  assert.equal(state.calls.includes('fix'), true);
  assert.equal(state.fixInput.design, state.designJob.analysis);
  assert.equal(state.fixInput.designArtifact, state.designJob.analysis.artifact);
  assert.equal(state.fixInput.bundle.files[0].path, 'index.js');
  assert.equal(state.fixInput.maxAttempts, 2);
  assert.equal(result.completed, false);
  assert.equal(result.stage, 'testing');
  assert.equal(state.deploymentPrepared, 0);
  assert.equal(state.releaseCreated, 0);
  assert.equal(state.lockReleased, 1);
});

test('pipeline does not invoke fixer when sandbox execution is not confirmed', async () => {
  const { runProjectPipeline, state } = loadPipeline({
    testResult: {
      passed: false,
      sandbox: { status: 'failed', executionStatus: 'not_confirmed', repairable: true }
    },
    canAttemptFix: () => false
  });
  const result = await runProjectPipeline({
    project: validProject(),
    adminTelegramId: '123'
  });

  assert.equal(state.calls.includes('fix'), false);
  assert.equal(result.completed, false);
  assert.equal(result.stage, 'testing');
  assert.equal(state.deploymentPrepared, 0);
  assert.equal(state.releaseCreated, 0);
});

test('pipeline releases its lock and records the failed stage when a build throws', async () => {
  const { runProjectPipeline, state } = loadPipeline({
    buildError: new Error('synthetic build failure SECRET_VALUE')
  });
  await assert.rejects(
    runProjectPipeline({ project: validProject(), adminTelegramId: '123' }),
    /Project pipeline stage failed/
  );
  assert.equal(state.failureReason, 'Project pipeline stage failed');
  assert.doesNotMatch(state.failureReason, /SECRET_VALUE|synthetic build failure/);
  assert.equal(state.calls.includes('fail-attempt'), true);
  assert.equal(state.lockReleased, 1);
  assert.equal(state.deploymentPrepared, 0);
  assert.equal(state.releaseCreated, 0);
});

test('pipeline does not run stages when another execution owns the project lock', async () => {
  const { runProjectPipeline, state } = loadPipeline({ lock: null });
  await assert.rejects(
    runProjectPipeline({ project: validProject(), adminTelegramId: '123' }),
    /هناك عملية تنفيذ أخرى تعمل على هذا المشروع/
  );
  assert.equal(state.calls.includes('analysis'), false);
  assert.equal(state.lockReleased, 0);
});


for (const route of ['ready_product_capabilities', 'existing_custom_project_pipeline']) {
  test('pipeline rejects a stale central plan fingerprint before ' + route, async () => {
    const dispatches = [];
    const { runProjectPipeline, state } = loadPipeline({
      analysisResult: {
        summary: 'analysis-ok',
        orchestrationPlan: validOrchestrationPlan({
          route,
          sourceFingerprint: 'b'.repeat(64),
          readyCapabilities: route === 'ready_product_capabilities'
            ? ['product.store.browse_products'] : [],
          blockedCapabilities: [],
          unknownCandidates: [],
          requiresCapabilityBuild: false
        })
      }
    });
    const result = await runProjectPipeline({
      project: validProject({
        spec: {
          description: 'Test project',
          orchestrationAnalysis: {
            requestedCapabilityKeys: route === 'ready_product_capabilities'
              ? ['product.store.browse_products'] : ['product.custom_ai.generate_report'],
            requiresCustomBuild: route === 'existing_custom_project_pipeline'
          }
        }
      }),
      adminTelegramId: '123',
      dispatchCapability: async input => {
        dispatches.push(input);
        return [];
      }
    });

    assert.equal(result.completed, false);
    assert.equal(result.stage, 'orchestration_safety_gate');
    assert.equal(dispatches.length, 0);
    assert.equal(state.calls.includes('build'), false);
    assert.equal(state.deploymentPrepared, 0);
    assert.equal(state.releaseCreated, 0);
    assert.equal(state.lockReleased, 1);
  });
}
