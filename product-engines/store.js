'use strict';

const { defineProductEngine } = require('../product-engine-contract');

module.exports = defineProductEngine({
  productKey: 'store',
  displayName: 'المتجر',
  implementationStatus: 'contract_only',
  customerFlows: ["browse_products","search_products","view_cart","add_to_cart","checkout","track_order"],
  customerActions: ["browse_products","view_cart","add_to_cart","remove_from_cart","request_checkout_quote","confirm_checkout","create_payment","cancel_order","track_order"],
  privilegedActions: [],
  internalActions: [],
  requiredIntegrations: ["owner_catalog_management_ui","fulfillment_lifecycle"],
  safetyRules: ["PostgreSQL هو المصدر المعتمد للمخزون والطلبات."]
});
