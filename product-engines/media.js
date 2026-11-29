'use strict';

const { defineProductEngine } = require('../product-engine-contract');

module.exports = defineProductEngine({
  productKey: 'media',
  displayName: 'مكتبة الأفلام والمسلسلات',
  implementationStatus: 'contract_only',
  customerFlows: ["browse_catalog","search_titles","view_details","request_access","request_external_capability","compare_provider_options","approve_provider_option"],
  customerActions: ["search_catalog","view_details","request_access","request_provider_options","approve_provider_option"],
  privilegedActions: [],
  internalActions: [],
  actionDescriptions: {
    search_catalog: "البحث في فهرس الأفلام والمسلسلات المصرّح بعرضها.",
    view_details: "عرض تفاصيل عنصر محدد من فهرس المحتوى.",
    request_access: "تسجيل طلب العميل للوصول إلى محتوى مع التحقق من صلاحيات الاستخدام.",
    request_provider_options: "طلب خيارات مزودين خارجيين عند الحاجة، دون افتراض تفعيل أي مزود.",
    approve_provider_option: "تسجيل موافقة العميل على خيار مزود معروض عليه."
  },
  requiredIntegrations: ["licensed_catalog_source"],
  safetyRules: ["لا تُنشر أو تُوزّع مواد إلا إذا كان العميل مخولاً باستخدامها."]
});
