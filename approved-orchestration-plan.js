'use strict';

const { createUniversalFactoryOrchestrator } = require('./universal-factory-orchestrator');

function createApprovedOrchestrationPlan(spec, options = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  const analysis = spec.orchestrationAnalysis;
  if (!analysis || typeof analysis !== 'object' || Array.isArray(analysis)) return null;

  const orchestrator = createUniversalFactoryOrchestrator({
    ...(typeof options.enabled === 'boolean' ? { enabled: options.enabled } : {}),
    ...(options.capabilityAdapter ? { capabilityAdapter: options.capabilityAdapter } : {})
  });

  return orchestrator.plan({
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
    customerApproved: true,
    dryRun: true
  });
}

function renderApprovedOrchestrationPlan(plan) {
  if (!plan) return '';
  const lines = [
    'تقييم العقل المركزي للقدرات (تخطيط فقط):',
    'مسار التخطيط: ' + plan.route,
    'حالة موافقة العميل: ' + plan.approvalState,
    'القدرات الجاهزة وفق فحص المحول: ' + (plan.readyCapabilities.length ? plan.readyCapabilities.join('، ') : 'لا توجد'),
    'القدرات المحجوبة: ' + (plan.blockedCapabilities.length ? plan.blockedCapabilities.join('، ') : 'لا توجد'),
    'القدرات التي تتطلب بناءً أو مراجعة: ' + (plan.unknownCandidates.length ? plan.unknownCandidates.join('، ') : 'لا توجد'),
    'السماح بالتنفيذ: لا'
  ];
  return lines.join('\n');
}

module.exports = { createApprovedOrchestrationPlan, renderApprovedOrchestrationPlan };
