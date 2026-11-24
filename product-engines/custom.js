'use strict';

const { defineProductEngine } = require('../product-engine-contract');

module.exports = defineProductEngine({
  productKey: 'custom',
  displayName: 'بوت مخصص',
  implementationStatus: 'contract_only',
  customerFlows: ["view_enabled_features","invoke_approved_workflows","request_human_help"],
  customerActions: ["submit_requirements","update_requirements","submit_specification"],
  privilegedActions: ["approve_specification"],
  internalActions: [],
  requiredIntegrations: ["approved_capability_snapshot","versioned_project_spec"],
  safetyRules: ["لا تُتاح إلا القدرات الموجودة في لقطة معتمدة للمشروع."]
});
