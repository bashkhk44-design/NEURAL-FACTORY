'use strict';

const { defineProductEngine } = require('../product-engine-contract');

module.exports = defineProductEngine({
  productKey: 'booking',
  displayName: 'الحجوزات',
  implementationStatus: 'contract_only',
  customerFlows: ["view_services","check_availability","reserve_slot","cancel_booking","view_booking"],
  customerActions: ["search_availability","request_reservation","confirm_reservation","reconcile_reservation","cancel_reservation"],
  privilegedActions: [],
  internalActions: [],
  requiredIntegrations: ["conflict_safe_slots","cancellation_policy","timezone_aware_schedule"],
  safetyRules: ["حجز الموعد يجب أن يكون ذرياً لمنع الحجز المزدوج."]
});
