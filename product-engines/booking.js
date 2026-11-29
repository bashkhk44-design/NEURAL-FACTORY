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
  actionDescriptions: {
    search_availability: "البحث عن المواعيد أو الفترات المتاحة وفق الخدمة والتوقيت المطلوب.",
    request_reservation: "إنشاء طلب حجز مبدئي دون اعتباره حجزاً مؤكداً.",
    confirm_reservation: "تأكيد الحجز بعد التحقق من توفر الفترة وموافقة العميل.",
    reconcile_reservation: "مطابقة حالة الحجز مع مصدر الحجز المعتمد لمعالجة حالات عدم اليقين.",
    cancel_reservation: "طلب إلغاء الحجز وفق سياسة الإلغاء."
  },
  actionDescriptions: {
    search_availability: "البحث عن المواعيد أو الفترات المتاحة وفق الخدمة والتوقيت المطلوب.",
    request_reservation: "إنشاء طلب حجز مبدئي دون اعتباره حجزاً مؤكداً.",
    confirm_reservation: "تأكيد الحجز بعد التحقق من توفر الفترة وموافقة العميل.",
    reconcile_reservation: "مطابقة حالة الحجز مع مصدر الحجز المعتمد لمعالجة حالات عدم اليقين.",
    cancel_reservation: "طلب إلغاء الحجز وفق سياسة الإلغاء."
  },
  requiredIntegrations: ["conflict_safe_slots","cancellation_policy","timezone_aware_schedule"],
  safetyRules: ["حجز الموعد يجب أن يكون ذرياً لمنع الحجز المزدوج."]
});
