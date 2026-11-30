'use strict';

function isApprovedCustomBuildPlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return false;
  return plan.mode === 'dry_run' &&
    plan.route === 'existing_custom_project_pipeline' &&
    plan.approvalState === 'customer_approved' &&
    plan.requiresCustomerApproval === false &&
    plan.dispatchAllowed === false &&
    Array.isArray(plan.sideEffects) &&
    plan.sideEffects.length === 0 &&
    Array.isArray(plan.missingRequirements) &&
    plan.missingRequirements.length === 0;
}

function requireApprovedCustomBuildPlan(plan, stage = 'AI stage') {
  if (!isApprovedCustomBuildPlan(plan)) {
    const error = new Error('Central orchestration plan is missing, stale, unapproved, or does not authorize the custom-build route.');
    error.code = 'ORCHESTRATION_PLAN_REQUIRED';
    error.stage = stage;
    throw error;
  }
  return plan;
}

module.exports = { isApprovedCustomBuildPlan, requireApprovedCustomBuildPlan };
