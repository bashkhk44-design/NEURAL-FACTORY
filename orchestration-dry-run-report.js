'use strict';

const { createOrchestrationSpecFingerprint } = require('./approved-orchestration-plan');

const ROUTES = new Set([
  'collect_requirements',
  'ready_product_capabilities',
  'existing_custom_project_pipeline'
]);

function safeList(value) {
  return Array.isArray(value)
    ? [...new Set(value.filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean))]
    : [];
}

function createOrchestrationDryRunReport(plan, spec) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan) ||
      plan.mode !== 'dry_run' ||
      plan.dispatchAllowed !== false ||
      !Array.isArray(plan.sideEffects) ||
      plan.sideEffects.length !== 0 ||
      !ROUTES.has(plan.route)) {
    throw new TypeError('A safe, recognized dry-run orchestration plan is required.');
  }

  const sourceFingerprint = createOrchestrationSpecFingerprint(spec);
  if (!sourceFingerprint ||
      typeof plan.sourceFingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/.test(plan.sourceFingerprint) ||
      plan.sourceFingerprint !== sourceFingerprint) {
    throw new Error('The dry-run plan does not match the current specification.');
  }

  const missingRequirements = safeList(plan.missingRequirements);
  const readyCapabilities = safeList(plan.readyCapabilities);
  const blockedCapabilities = safeList(plan.blockedCapabilities);
  const unknownCandidates = safeList(plan.unknownCandidates);
  const requestedCapabilities = safeList(plan.requestedCapabilityKeys);

  let buildStatus = 'planned_not_started';
  let buildReason = 'The custom-build route is identified, but execution remains disabled.';
  if (plan.route === 'collect_requirements' || missingRequirements.length > 0) {
    buildStatus = 'blocked_missing_requirements';
    buildReason = 'Required customer information is incomplete.';
  } else if (plan.route === 'ready_product_capabilities') {
    buildStatus = 'awaiting_capability_dispatch';
    buildReason = 'Ready capabilities are identified, but their dispatcher is not connected.';
  }

  return Object.freeze({
    schemaVersion: 1,
    mode: 'dry_run',
    status: 'planning_only',
    sourceFingerprint,
    route: plan.route,
    capabilitySelection: Object.freeze({
      requested: Object.freeze(requestedCapabilities),
      selected: Object.freeze(readyCapabilities),
      blocked: Object.freeze(blockedCapabilities),
      requiresBuilderOrReview: Object.freeze(unknownCandidates)
    }),
    build: Object.freeze({
      status: buildStatus,
      started: false,
      reason: buildReason
    }),
    testing: Object.freeze({
      status: 'not_run',
      started: false,
      strategy: 'sandbox_acceptance_suite',
      prerequisite: 'A completed build artifact is required before tests can run.'
    }),
    delivery: Object.freeze({
      status: 'not_ready',
      deploymentStarted: false,
      deployed: false,
      prerequisite: 'A completed build and passing sandbox tests are required before delivery review.'
    }),
    safety: Object.freeze({
      customerApprovalState: plan.approvalState || 'unknown',
      dispatchAllowed: false,
      externalCallsAllowed: false,
      sideEffects: Object.freeze([])
    })
  });
}

function renderOrchestrationDryRunReport(report) {
  if (!report || report.mode !== 'dry_run' || report.status !== 'planning_only') return '';
  const names = values => values.length ? values.join('، ') : 'لا توجد';
  const buildLabels = {
    planned_not_started: 'مخطط ولم يبدأ',
    blocked_missing_requirements: 'متوقف بسبب متطلبات ناقصة',
    awaiting_capability_dispatch: 'بانتظار ربط منفّذ القدرات الجاهزة'
  };
  return [
    'خطة التشغيل التجريبية (تخطيط فقط):',
    'المسار: ' + report.route,
    'القدرات المختارة: ' + names(report.capabilitySelection.selected),
    'القدرات المحجوبة: ' + names(report.capabilitySelection.blocked),
    'قدرات تحتاج بناءً أو مراجعة: ' + names(report.capabilitySelection.requiresBuilderOrReview),
    'حالة البناء: ' + (buildLabels[report.build.status] || report.build.status),
    'الاختبار: لم يُنفّذ',
    'التسليم: غير جاهز',
    'التنفيذ والإرسال الخارجي: متوقفان'
  ].join('\\n');
}

module.exports = { createOrchestrationDryRunReport, renderOrchestrationDryRunReport };
