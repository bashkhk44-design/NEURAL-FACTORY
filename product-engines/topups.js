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
  actionDescriptions: {
    browse_offers: "عرض عروض الشحن والأرصدة المتاحة من مصدر معتمد.",
    request_quote: "إنشاء طلب تسعير للشحن قبل تأكيد أي عملية.",
    confirm_order: "تأكيد طلب الشحن بعد عرض التفاصيل والحصول على موافقة صريحة.",
    track_order: "عرض حالة طلب الشحن ومتابعة تنفيذه.",
    request_refund: "تسجيل طلب استرداد ومتابعة مساره."
  },
  actionDescriptions: {
    browse_offers: "عرض عروض الشحن والأرصدة المتاحة من مصدر معتمد.",
    request_quote: "إنشاء طلب تسعير للشحن قبل تأكيد أي عملية.",
    confirm_order: "تأكيد طلب الشحن بعد عرض التفاصيل والحصول على موافقة صريحة.",
    track_order: "عرض حالة طلب الشحن ومتابعة تنفيذه.",
    request_refund: "تسجيل طلب استرداد ومتابعة مساره."
  },
  requiredIntegrations: ["approved_topup_provider","idempotency","reconciliation","refund_workflow"],
  safetyRules: ["لا يتم تأكيد الشحن أو الخصم دون مزود معتمد وتأكيد صريح من العميل."]
});
