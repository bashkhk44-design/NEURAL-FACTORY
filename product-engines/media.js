'use strict';

const { defineProductEngine } = require('../product-engine-contract');

module.exports = defineProductEngine({
  productKey: 'media',
  displayName: 'مكتبة الأفلام والمسلسلات',
  implementationStatus: 'contract_only',
  customerFlows: ["browse_catalog","search_titles","view_details","request_access"],
  customerActions: ["search_catalog","view_details","request_access"],
  privilegedActions: [],
  internalActions: [],
  requiredIntegrations: ["licensed_catalog_source"],
  safetyRules: ["لا تُنشر أو تُوزّع مواد إلا إذا كان العميل مخولاً باستخدامها."]
});
