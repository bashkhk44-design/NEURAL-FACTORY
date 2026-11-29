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
  actionDescriptions: {
    browse_products: "عرض المنتجات المنشورة والمتاحة في كتالوج المتجر.",
    view_cart: "عرض محتويات سلة العميل وكمياتها.",
    add_to_cart: "إضافة منتج أو زيادة كميته في سلة العميل.",
    remove_from_cart: "إزالة منتج أو تخفيض كميته من سلة العميل.",
    request_checkout_quote: "حساب عرض إجمالي للسلة والشحن والرسوم قبل إتمام الشراء.",
    confirm_checkout: "تأكيد إتمام الطلب بعد مراجعة العميل للتفاصيل.",
    create_payment: "إنشاء طلب دفع مرتبط بالطلب دون اعتبار الدفع ناجحاً قبل التحقق.",
    cancel_order: "طلب إلغاء الطلب وفق حالته وسياسة المتجر.",
    track_order: "عرض حالة الطلب ومعلومات تنفيذه."
  },
  actionDescriptions: {
    browse_products: "عرض المنتجات المنشورة والمتاحة في كتالوج المتجر.",
    view_cart: "عرض محتويات سلة العميل وكمياتها.",
    add_to_cart: "إضافة منتج أو زيادة كميته في سلة العميل.",
    remove_from_cart: "إزالة منتج أو تخفيض كميته من سلة العميل.",
    request_checkout_quote: "حساب عرض إجمالي للسلة والشحن والرسوم قبل إتمام الشراء.",
    confirm_checkout: "تأكيد إتمام الطلب بعد مراجعة العميل للتفاصيل.",
    create_payment: "إنشاء طلب دفع مرتبط بالطلب دون اعتبار الدفع ناجحاً قبل التحقق.",
    cancel_order: "طلب إلغاء الطلب وفق حالته وسياسة المتجر.",
    track_order: "عرض حالة الطلب ومعلومات تنفيذه."
  },
  requiredIntegrations: ["owner_catalog_management_ui","fulfillment_lifecycle"],
  safetyRules: ["PostgreSQL هو المصدر المعتمد للمخزون والطلبات."]
});
