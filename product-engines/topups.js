'use strict';

const { defineProductEngine } = require('../product-engine-contract');

module.exports = defineProductEngine({
  productKey: 'topups',
  displayName: 'شحن الألعاب والأرصدة',
  implementationStatus: 'contract_only',
  customerFlows: ["browse_offers","request_quote","confirm_order","track_order","request_refund"],
  customerActions: ["browse_offers","request_quote","confirm_order","track_order","request_refund"],
  privilegedActions: [],
  internalActions: [],
  requiredIntegrations: ["approved_topup_provider","idempotency","reconciliation","refund_workflow"],
  safetyRules: ["لا يتم تأكيد الشحن أو الخصم دون مزود معتمد وتأكيد صريح من العميل."]
});
