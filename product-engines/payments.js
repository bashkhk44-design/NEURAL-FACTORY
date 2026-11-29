'use strict';

const { defineProductEngine } = require('../product-engine-contract');

module.exports = defineProductEngine({
  productKey: 'payments',
  displayName: 'المدفوعات',
  implementationStatus: 'contract_only',
  customerFlows: ["view_payment_methods","create_payment_request","view_payment_status","request_receipt"],
  customerActions: ["create_payment","reconcile_payment"],
  privilegedActions: [],
  internalActions: ["process_webhook"],
  actionDescriptions: {
    create_payment: "إنشاء طلب دفع عبر مزود معتمد دون تسجيل نجاح الدفع قبل التحقق.",
    reconcile_payment: "مطابقة حالة الدفع مع سجل أو تأكيد المزود لمعالجة حالات الالتباس.",
    process_webhook: "معالجة إشعار دفع وارد بعد التحقق من توقيعه وسياقه ومنع التكرار."
  },
  actionDescriptions: {
    create_payment: "إنشاء طلب دفع عبر مزود معتمد دون تسجيل نجاح الدفع قبل التحقق.",
    reconcile_payment: "مطابقة حالة الدفع مع سجل أو تأكيد المزود لمعالجة حالات الالتباس.",
    process_webhook: "معالجة إشعار دفع وارد بعد التحقق من توقيعه وسياقه ومنع التكرار."
  },
  requiredIntegrations: ["approved_payment_provider","signed_webhook_verification","idempotency"],
  safetyRules: ["لا تُجمع بيانات البطاقات أو أسرار مزود الدفع داخل Telegram. لا يُسجل الدفع ناجحاً دون تحقق المزود."]
});
