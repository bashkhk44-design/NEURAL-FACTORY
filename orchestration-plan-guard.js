'use strict';

const VALID_ROUTES = new Set([
  'collect_requirements',
  'ready_product_capabilities',
  'existing_custom_project_pipeline'
]);

function isApprovedOrchestrationPlan(plan, expectedFingerprint = null) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return false;
  return plan.mode === 'dry_run' &&
    VALID_ROUTES.has(plan.route) &&
    plan.approvalState === 'customer_approved' &&
    plan.requiresCustomerApproval === false &&
    plan.dispatchAllowed === false &&
    Array.isArray(plan.sideEffects) &&
    plan.sideEffects.length === 0 &&
    Array.isArray(plan.missingRequirements) &&
    typeof plan.sourceFingerprint === 'string' &&
    /^[a-f0-9]{64}$/.test(plan.sourceFingerprint) &&
    (expectedFingerprint === null || plan.sourceFingerprint === expectedFingerprint);
}

function requireApprovedOrchestrationPlan(plan, stage = 'project pipeline', expectedFingerprint = null) {
  if (!isApprovedOrchestrationPlan(plan, expectedFingerprint)) {
    const error = new Error('Central orchestration plan is missing, stale, unapproved, or unsafe for routing.');
    error.code = 'ORCHESTRATION_PLAN_REQUIRED';
    error.stage = stage;
    throw error;
  }
  return plan;
}

function isApprovedCustomBuildPlan(plan, expectedFingerprint = null) {
  return isApprovedOrchestrationPlan(plan, expectedFingerprint) &&
    plan.route === 'existing_custom_project_pipeline' &&
    plan.missingRequirements.length === 0;
}

function requireApprovedCustomBuildPlan(plan, stage = 'AI stage', expectedFingerprint = null) {
  if (!isApprovedCustomBuildPlan(plan, expectedFingerprint)) {
    const error = new Error('Central orchestration plan is missing, stale, unapproved, or does not authorize the custom-build route.');
    error.code = 'ORCHESTRATION_PLAN_REQUIRED';
    error.stage = stage;
    throw error;
  }
  return plan;
}

module.exports = {
  isApprovedOrchestrationPlan,
  requireApprovedOrchestrationPlan,
  isApprovedCustomBuildPlan,
  requireApprovedCustomBuildPlan
};
