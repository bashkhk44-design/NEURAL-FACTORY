'use strict';

const { defineProductEngine } = require('../product-engine-contract');

module.exports = defineProductEngine({
  productKey: 'restaurant',
  displayName: 'المطعم',
  implementationStatus: 'contract_only',
  customerFlows: ["view_menu","add_order_item","submit_order","choose_delivery","track_order"],
  customerActions: ["browse_menu","request_order_quote","confirm_order","track_order","cancel_order"],
  privilegedActions: [],
  internalActions: [],
  requiredIntegrations: ["menu_catalog","order_lifecycle","operator_handoff"],
  safetyRules: ["لا يُقبل الطلب قبل تأكيد تفاصيله وطريقة الاستلام أو التوصيل."]
});
