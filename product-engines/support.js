'use strict';

const { defineProductEngine } = require('../product-engine-contract');

module.exports = defineProductEngine({
  productKey: 'support',
  displayName: 'الدعم الفني',
  implementationStatus: 'contract_only',
  customerFlows: ["browse_faq","create_ticket","add_ticket_message","view_ticket","request_human_handoff"],
  customerActions: ["open_ticket","list_tickets","get_ticket","reply","escalate","close_ticket"],
  privilegedActions: ["staff_reply"],
  internalActions: ["recover_initial_message"],
  requiredIntegrations: ["ticket_ownership","conversation_escalation"],
  safetyRules: ["يجب حفظ ملكية المحادثة وحالة التصعيد إلى موظف بشري."]
});
