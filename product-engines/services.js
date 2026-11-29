'use strict';

const { defineProductEngine } = require('../product-engine-contract');

module.exports = defineProductEngine({
  productKey: 'services',
  displayName: 'الخدمات',
  implementationStatus: 'contract_only',
  customerFlows: ["browse_services","request_service","provide_details","track_request","cancel_request"],
  customerActions: ["submit_request","request_quote","confirm_quote","track_request","accept_delivery"],
  privilegedActions: [],
  internalActions: [],
  actionDescriptions: {
    submit_request: "إرسال طلب خدمة جديد مع تفاصيل العميل المطلوبة.",
    request_quote: "طلب تسعير الخدمة قبل الالتزام بتنفيذها.",
    confirm_quote: "تأكيد العميل قبول عرض سعر محدد.",
    track_request: "عرض حالة طلب الخدمة وتحديثاته.",
    accept_delivery: "تسجيل قبول العميل للتسليم أو المخرجات المقدمة."
  },
  actionDescriptions: {
    submit_request: "إرسال طلب خدمة جديد مع تفاصيل العميل المطلوبة.",
    request_quote: "طلب تسعير الخدمة قبل الالتزام بتنفيذها.",
    confirm_quote: "تأكيد العميل قبول عرض سعر محدد.",
    track_request: "عرض حالة طلب الخدمة وتحديثاته.",
    accept_delivery: "تسجيل قبول العميل للتسليم أو المخرجات المقدمة."
  },
  requiredIntegrations: ["tenant_scoped_requests","status_lifecycle"],
  safetyRules: ["كل طلب مرتبط بالبوت والعميل المالك ولا يمكن الوصول لطلبات مستأجر آخر."]
});
