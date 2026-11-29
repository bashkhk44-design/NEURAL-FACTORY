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
  actionDescriptions: {
    browse_menu: "عرض قائمة الطعام والأصناف المتاحة.",
    request_order_quote: "حساب ملخص الطلب وأسعاره قبل تأكيده.",
    confirm_order: "تأكيد طلب الطعام بعد مراجعة الأصناف وطريقة الاستلام أو التوصيل.",
    track_order: "عرض حالة طلب المطعم ومتابعة تجهيزه.",
    cancel_order: "طلب إلغاء طلب المطعم وفق حالته وسياسة التشغيل."
  },
  actionDescriptions: {
    browse_menu: "عرض قائمة الطعام والأصناف المتاحة.",
    request_order_quote: "حساب ملخص الطلب وأسعاره قبل تأكيده.",
    confirm_order: "تأكيد طلب الطعام بعد مراجعة الأصناف وطريقة الاستلام أو التوصيل.",
    track_order: "عرض حالة طلب المطعم ومتابعة تجهيزه.",
    cancel_order: "طلب إلغاء طلب المطعم وفق حالته وسياسة التشغيل."
  },
  requiredIntegrations: ["menu_catalog","order_lifecycle","operator_handoff"],
  safetyRules: ["لا يُقبل الطلب قبل تأكيد تفاصيله وطريقة الاستلام أو التوصيل."]
});
