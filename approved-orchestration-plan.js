'use strict';

const crypto = require('node:crypto');
const { createUniversalFactoryOrchestrator } = require('./universal-factory-orchestrator');

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== 'object') return value;
  return Object.keys(value).sort().reduce((result, key) => {
    result[key] = canonicalize(value[key]);
    return result;
  }, {});
}

function createOrchestrationSpecFingerprint(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  // The plan is derived from the approved specification. Exclude it from the
  // source hash so the plan can carry a stable fingerprint without recursion.
  const sourceSpec = { ...spec };
  delete sourceSpec.orchestrationPlan;
  return crypto.createHash('sha256')
    .update(JSON.stringify(canonicalize(sourceSpec)))
    .digest('hex');
}

function createApprovedOrchestrationPlan(spec, options = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  const analysis = spec.orchestrationAnalysis;
  if (!analysis || typeof analysis !== 'object' || Array.isArray(analysis)) return null;

  const orchestrator = createUniversalFactoryOrchestrator({
    ...(typeof options.enabled === 'boolean' ? { enabled: options.enabled } : {}),
    ...(options.capabilityAdapter ? { capabilityAdapter: options.capabilityAdapter } : {})
  });

  const plan = orchestrator.plan({
    analysis: {
      summary: typeof analysis.summary === 'string' ? analysis.summary : '',
      requestedCapabilityKeys: Array.isArray(analysis.requestedCapabilityKeys)
        ? analysis.requestedCapabilityKeys
        : [],
      missingRequirements: Array.isArray(analysis.missingRequirements)
        ? analysis.missingRequirements
        : [],
      requiresCustomBuild: analysis.requiresCustomBuild === true
    },
    // This function is called only after the customer has approved the specification.
    // It does not represent approval of the estimate, budget, or execution.
    customerApproved: true,
    dryRun: true
  });
  return Object.freeze({
    ...plan,
    sourceFingerprint: createOrchestrationSpecFingerprint(spec)
  });
}

function renderApprovedOrchestrationPlan(plan) {
  if (!plan) return '';
  const lines = [
    'تقييم العقل المركزي للقدرات (تخطيط فقط):',
    'مسار التخطيط: ' + plan.route,
    'حالة اعتماد المواصفات: ' + (plan.specificationApprovalState === 'approved' ? 'معتمدة' : 'بانتظار الاعتماد'),
    'حالة اعتماد الميزانية: لم تُقيّم بعد؛ يلزم تقدير منفصل وموافقة صريحة',
    'تفويض التنفيذ: ' + (plan.executionAuthorization === 'authorized' ? 'مصرّح' : 'غير مصرّح'),
    'القدرات الجاهزة وفق فحص المحول: ' + (plan.readyCapabilities.length ? plan.readyCapabilities.join('، ') : 'لا توجد'),
    'القدرات المحجوبة: ' + (plan.blockedCapabilities.length ? plan.blockedCapabilities.join('، ') : 'لا توجد'),
    'القدرات التي تتطلب بناءً أو مراجعة: ' + (plan.unknownCandidates.length ? plan.unknownCandidates.join('، ') : 'لا توجد'),
    'السماح بالتنفيذ: لا'
  ];
  return lines.join('\n');
}

module.exports = { createApprovedOrchestrationPlan, createOrchestrationSpecFingerprint, renderApprovedOrchestrationPlan };
