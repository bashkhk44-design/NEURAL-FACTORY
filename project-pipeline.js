'use strict';

const {
  createProjectAiJob,
  getLatestCompletedProjectAiJob,
  getProjectApprovalState,
  startProjectAiJobAttempt,
  completeProjectAiJobAttempt,
  failProjectAiJobAttempt,
  acquireProjectPipelineLock,
  releaseProjectPipelineLock
} = require('./project-db');

const { getProjectSecretNames } = require('./project-db');
const { analyzeProject } = require('./gemini-analyst');
const { buildProject } = require('./ai-builder');
const { testProjectBundle } = require('./ai-tester');
const { fixProject, canAttemptFix } = require('./ai-fixer');
const { prepareDeployment } = require('./ai-deployer');
const { buildReleaseReport, createReleaseCandidate } = require('./project-release');
const { safeErrorSummary } = require('./lib/safe-error-summary');
const { requireApprovedOrchestrationPlan, requireApprovedCustomBuildPlan } = require('./orchestration-plan-guard');
const { createOrchestrationSpecFingerprint } = require('./approved-orchestration-plan');
const { getProjectCustomerExecutionAuthorization } = require('./project-customer-estimates');

async function runStage({
  projectId,
  adminTelegramId,
  jobType,
  execute,
  onProgress,
  forceRetry = false
}) {
  const job = await createProjectAiJob({
    projectId,
    adminTelegramId,
    jobType
  });

  if (job.status === 'completed' && job.analysis && !forceRetry) {
    if (onProgress) {
      await onProgress('استخدام نتيجة المرحلة المحفوظة: ' + jobType);
    }
    return job.analysis;
  }

  if (job.status === 'running') {
    throw new Error('المرحلة قيد التنفيذ بالفعل: ' + jobType);
  }

  const attempt = await startProjectAiJobAttempt(job.id, {
    allowCompleted: forceRetry
  });

  if (!attempt) {
    throw new Error('تعذر بدء محاولة جديدة للمرحلة: ' + jobType);
  }

  try {
    if (onProgress) {
      await onProgress(
        'بدأت المرحلة: ' + jobType +
        ' | المحاولة رقم ' + attempt.attempt_no
      );
    }

    const result = await execute();

    const saved = await completeProjectAiJobAttempt(
      attempt.id,
      job.id,
      result
    );

    if (!saved) {
      throw new Error('تعذر حفظ نتيجة المرحلة: ' + jobType);
    }

    return result;
  } catch (error) {
    const safeMessage = safeErrorSummary(error, 'Project pipeline stage failed');
    try {
      await failProjectAiJobAttempt(
        attempt.id,
        job.id,
        safeMessage
      );
    } catch (saveError) {
      console.error(
        'PIPELINE FAILURE SAVE ERROR:',
        safeErrorSummary(saveError, 'Failure state persistence failed')
      );
    }

    throw new Error(safeMessage);
  }
}

async function runProjectPipeline({
  project,
  adminTelegramId,
  onProgress,
  capabilityAdapter = null,
  dispatchCapability = null
}) {
  if (!project || !project.project_id || !project.spec) {
    throw new Error('المشروع غير مكتمل أو لا يملك مواصفات معتمدة.');
  }

  const projectId = Number(project.project_id);

  const designJob = await getLatestCompletedProjectAiJob({
    projectId,
    jobType: 'design'
  });

  if (!designJob || Number(designJob.spec_version) !== Number(project.spec_version)) {
    throw new Error('يجب إكمال تصميم المشروع الحالي أولاً قبل التنفيذ.');
  }

  const approvals = await getProjectApprovalState({
    projectId,
    specVersion: project.spec_version,
    designJobId: designJob.id,
    adminTelegramId
  });

  if (!approvals?.construction_points_approved || !approvals?.design_approved) {
    throw new Error('التنفيذ محظور حتى اعتماد نقاط البناء ووثيقة التصميم من أزرار الاعتماد في بوت المدير.');
  }

  const customerAuthorization = await getProjectCustomerExecutionAuthorization({
    projectId,
    specVersion: project.spec_version,
    adminTelegramId
  });
  if (!customerAuthorization) {
    throw new Error('التنفيذ محظور حتى تسجل موافقة العميل على التقدير ثم يمنح تفويضاً مستقلاً لبدء التنفيذ.');
  }

  const lock = await acquireProjectPipelineLock(projectId);

  if (!lock) {
    throw new Error(
      'هناك عملية تنفيذ أخرى تعمل على هذا المشروع. انتظر حتى تنتهي.'
    );
  }

  try {
    const stage = (jobType, execute, options = {}) =>
      runStage({
        projectId,
        adminTelegramId,
        jobType,
        execute,
        onProgress,
        ...options
      });

    const analysis = await stage('analysis', () =>
      analyzeProject({
        project,
        orchestrationOptions: capabilityAdapter ? { capabilityAdapter } : {}
      })
    );

    const hasOrchestrationInput = project.spec.orchestrationAnalysis &&
      typeof project.spec.orchestrationAnalysis === 'object' &&
      !Array.isArray(project.spec.orchestrationAnalysis);
    const orchestrationPlan = analysis?.orchestrationPlan || null;

    if (hasOrchestrationInput && !orchestrationPlan) {
      return {
        completed: false,
        projectId,
        stage: 'orchestration_safety_gate',
        analysis,
        summary: 'توقف البناء لأن تقييم العقل المركزي غير متاح رغم وجود بيانات توجيه للمشروع.'
      };
    }

    if (orchestrationPlan) {
      const expectedFingerprint = createOrchestrationSpecFingerprint(project.spec);
      if (!requireApprovedOrchestrationPlan(orchestrationPlan, 'project pipeline', expectedFingerprint)) {
        return {
          completed: false,
          projectId,
          stage: 'orchestration_safety_gate',
          analysis,
          summary: 'توقف البناء لأن خطة العقل المركزي مفقودة أو قديمة أو لا تطابق إصدار المواصفات الحالي.'
        };
      }

      const safePlanningOnly = orchestrationPlan.mode === 'dry_run' &&
        orchestrationPlan.approvalState === 'customer_approved' &&
        orchestrationPlan.requiresCustomerApproval === false &&
        orchestrationPlan.dispatchAllowed === false &&
        Array.isArray(orchestrationPlan.sideEffects) &&
        orchestrationPlan.sideEffects.length === 0 &&
        Array.isArray(orchestrationPlan.missingRequirements);

      if (!safePlanningOnly) {
        return {
          completed: false,
          projectId,
          stage: 'orchestration_safety_gate',
          analysis,
          summary: 'توقف البناء لأن خطة العقل المركزي لا تثبت حالة تخطيط آمنة وموافقة عميل محفوظة.'
        };
      }

      if (orchestrationPlan.route === 'collect_requirements' ||
          orchestrationPlan.missingRequirements.length > 0) {
        return {
          completed: false,
          projectId,
          stage: 'requirements',
          analysis,
          summary: 'لم يبدأ AI BUILDER لأن العقل المركزي يحدد متطلبات ناقصة. يجب استكمالها واعتماد إصدار مواصفات جديد أولاً.'
        };
      }

      if (orchestrationPlan.route === 'ready_product_capabilities') {
        const readyCapabilities = Array.isArray(orchestrationPlan.readyCapabilities)
          ? orchestrationPlan.readyCapabilities : [];
        const blockedCapabilities = Array.isArray(orchestrationPlan.blockedCapabilities)
          ? orchestrationPlan.blockedCapabilities : [];
        const unknownCandidates = Array.isArray(orchestrationPlan.unknownCandidates)
          ? orchestrationPlan.unknownCandidates : [];
        const supportedCapability = 'product.store.browse_products';
        if (readyCapabilities.length !== 1 || readyCapabilities[0] !== supportedCapability ||
            blockedCapabilities.length > 0 || unknownCandidates.length > 0 ||
            orchestrationPlan.requiresCapabilityBuild === true) {
          return {
            completed: false,
            projectId,
            stage: 'capability_dispatch',
            analysis,
            summary: 'لم يبدأ التنفيذ: هذا المسار التجريبي يدعم حالياً قدرة عرض منتجات المتجر وحدها، وأي قدرة أخرى تبقى محظورة حتى ربطها واختبارها.'
          };
        }
        if (typeof dispatchCapability !== 'function') {
          return {
            completed: false,
            projectId,
            stage: 'capability_dispatch',
            analysis,
            summary: 'لم يبدأ التنفيذ: منفّذ القدرة غير متاح في هذا السياق.'
          };
        }
        const capabilityResult = await dispatchCapability({
          project,
          adminTelegramId,
          capabilityKey: supportedCapability
        });
        return {
          completed: false,
          capabilityDispatchCompleted: true,
          projectId,
          stage: 'capability_dispatch',
          analysis,
          capabilityResults: [{ capabilityKey: supportedCapability, result: capabilityResult }],
          summary: 'تم تنفيذ قدرة عرض منتجات المتجر عبر منفّذ المحرك بعد اجتياز موافقات المشروع وملف القدرات المعتمد. لم يبدأ بناء مخصص ولم يتم النشر.'
        };
      }

      if (orchestrationPlan.route !== 'existing_custom_project_pipeline') {
        return {
          completed: false,
          projectId,
          stage: 'orchestration_route',
          analysis,
          summary: 'توقف البناء لأن مسار العقل المركزي غير معروف أو غير مدعوم.'
        };
      }
    }

    requireApprovedCustomBuildPlan(orchestrationPlan, 'AI BUILDER', createOrchestrationSpecFingerprint(project.spec));

    const design = designJob.analysis;
    if (!design?.artifact ||
        Number(design.artifact.specVersion) !== Number(project.spec_version) ||
        !design.artifact.sourceFingerprint) {
      throw new Error('التصميم المعتمد لا يحتوي وثيقة منظمة مطابقة لإصدار المواصفات الحالي. أعد التصميم واعتماده قبل البناء.');
    }

    const build = await stage('build', () =>
      buildProject({ project, analysis, design }),
      { forceRetry: true }
    );

    const test = await stage('test', () =>
      testProjectBundle({ bundle: build, designArtifact: design.artifact }),
      { forceRetry: true }
    );

    let finalBundle = build;
    let finalTest = test;
    let fixResult = null;

    if (!test.passed && canAttemptFix(test)) {
      const previousFix = await getLatestCompletedProjectAiJob({
        projectId,
        jobType: 'fix'
      });

      const previousPostFixTest =
        await getLatestCompletedProjectAiJob({
          projectId,
          jobType: 'test_after_fix'
        });

      const previousFixResult = previousFix?.analysis || null;
      const previousPostFixResult =
        previousPostFixTest?.analysis || null;

      if (
        previousPostFixResult?.passed === true &&
        previousPostFixResult?.designFingerprint === design.artifact.sourceFingerprint &&
        previousFixResult?.bundle
      ) {
        if (onProgress) {
          await onProgress(
            'استخدام نتيجة الإصلاح والاختبار الناجحة المحفوظة.'
          );
        }

        fixResult = previousFixResult;
        finalBundle = fixResult.bundle;
        finalTest = previousPostFixResult;
      } else {
        const retryFix =
          previousFixResult?.passed === false ||
          previousPostFixResult?.passed === false;

        fixResult = await stage(
          'fix',
          () => fixProject({
            project,
            analysis,
            design,
            designArtifact: design.artifact,
            bundle: build,
            maxAttempts: 2
          }),
          { forceRetry: Boolean(retryFix) }
        );

        finalBundle = fixResult.bundle;

        if (!fixResult.passed && !canAttemptFix(fixResult.testResult)) {
          return {
            completed: false,
            projectId,
            stage: 'testing_environment',
            analysis,
            design,
            build,
            test,
            fixResult,
            finalTest: fixResult.testResult,
            summary: 'توقف الإصلاح لأن بيئة الاختبار لم تؤكد تنفيذ مجموعة الاختبارات بعد التعديل.'
          };
        }

        finalTest = await stage(
          'test_after_fix',
          async () => fixResult.testResult,
          { forceRetry: true }
        );
      }
    }

    if (!finalTest.passed) {
      return {
        completed: false,
        projectId,
        stage: 'testing',
        analysis,
        design,
        build,
        test,
        fixResult,
        finalTest,
        summary:
          'توقف التنفيذ لأن الاختبارات لم تنجح. لن يتم تجهيز النشر.'
      };
    }

    const deployment = await stage(
      'deploy_precheck',
      async () => {
        if (!project.telegram_user_id) {
          throw new Error('لا يوجد معرّف العميل الموثوق لهذا المشروع.');
        }

        const configuredEnvNames = await getProjectSecretNames({
          telegramUserId: project.telegram_user_id,
          projectId
        });

        return prepareDeployment({
          bundle: finalBundle,
          testResult: finalTest,
          approved: false,
          configuredEnvNames
        });
      },
      { forceRetry: true }
    );

    const releaseReport = buildReleaseReport({
      project,
      spec: project.spec,
      design,
      testResult: finalTest,
      deployment
    });
    const releaseCandidate = await createReleaseCandidate({
      project,
      designJobId: designJob.id,
      adminTelegramId,
      report: releaseReport,
      bundle: finalBundle
    });

    return {
      completed: true,
      projectId,
      analysis,
      design,
      build: finalBundle,
      test: finalTest,
      fixResult,
      deployment,
      releaseCandidate,
      releaseReport,
      deployed: false,
      summary:
        'اكتمل البناء والاختبار، وتم إنشاء إصدار ثابت بانتظار موافقة العميل ثم المدير. لم يتم النشر.'
    };
  } finally {
    await releaseProjectPipelineLock(lock, projectId);
  }
}

module.exports = { runProjectPipeline };
