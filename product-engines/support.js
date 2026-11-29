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
  actionDescriptions: {
    open_ticket: "إنشاء تذكرة دعم جديدة مرتبطة بالعميل والمحادثة.",
    list_tickets: "عرض تذاكر الدعم التي يملك العميل صلاحية الوصول إليها.",
    get_ticket: "عرض تفاصيل تذكرة محددة بعد التحقق من ملكيتها.",
    reply: "إضافة رد العميل إلى تذكرة الدعم.",
    escalate: "تصعيد التذكرة إلى موظف أو مسار دعم بشري.",
    close_ticket: "طلب إغلاق تذكرة الدعم وفق قواعد دورة حياتها.",
    staff_reply: "إضافة رد موظف مخوّل إلى تذكرة الدعم.",
    recover_initial_message: "استعادة رسالة البداية اللازمة لاستكمال سياق التذكرة داخلياً."
  },
  actionDescriptions: {
    open_ticket: "إنشاء تذكرة دعم جديدة مرتبطة بالعميل والمحادثة.",
    list_tickets: "عرض تذاكر الدعم التي يملك العميل صلاحية الوصول إليها.",
    get_ticket: "عرض تفاصيل تذكرة محددة بعد التحقق من ملكيتها.",
    reply: "إضافة رد العميل إلى تذكرة الدعم.",
    escalate: "تصعيد التذكرة إلى موظف أو مسار دعم بشري.",
    close_ticket: "طلب إغلاق تذكرة الدعم وفق قواعد دورة حياتها.",
    staff_reply: "إضافة رد موظف مخوّل إلى تذكرة الدعم.",
    recover_initial_message: "استعادة رسالة البداية اللازمة لاستكمال سياق التذكرة داخلياً."
  },
  requiredIntegrations: ["ticket_ownership","conversation_escalation"],
  safetyRules: ["يجب حفظ ملكية المحادثة وحالة التصعيد إلى موظف بشري."]
});
