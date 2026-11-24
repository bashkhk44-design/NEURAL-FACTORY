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
  requiredIntegrations: ["owner_menu_management_ui","staff_order_operations","fulfillment_lifecycle"],
  safetyRules: ["لا يُقبل الطلب قبل تأكيد تفاصيله وطريقة الاستلام أو التوصيل."]
});
