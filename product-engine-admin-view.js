'use strict';

const { listProductEngines } = require('./product-engine-registry');
const { isProductEngineRuntimeReady } = require('./product-engine-readiness');

function formatProductEngineAdminStatus(engines = listProductEngines()) {
  if (!Array.isArray(engines)) throw new TypeError('Product engine list must be an array.');
  const expected = ['media', 'topups', 'store', 'restaurant', 'booking', 'services', 'support', 'payments', 'custom'];
  const byKey = new Map(engines.map(engine => [engine.productKey, engine]));
  if (byKey.size !== engines.length || expected.some(key => !byKey.has(key)) ||
      engines.length !== expected.length) {
    throw new Error('Product engine registry does not match the nine-engine contract.');
  }

  const implemented = engines.filter(isProductEngineRuntimeReady).length;
  const lines = [
    '🧠 حالة محركات BOSS التسعة',
    'الجاهز للتشغيل: ' + implemented + '/9',
    'المحركات غير الجاهزة تبقى مغلقة تلقائياً.',
    ''
  ];

  for (const key of expected) {
    const engine = byKey.get(key);
    const ready = isProductEngineRuntimeReady(engine);
    const statusLabel = ready
      ? 'implemented'
      : engine.implementationStatus === 'implemented'
        ? 'not_ready — بيانات أو تكاملات ناقصة'
        : 'contract_only — قيد البناء';
    lines.push(
      (ready ? '✅ ' : '⏳ ') + engine.displayName,
      'الحالة: ' + statusLabel
    );
    if (!ready) {
      const adapterDependencies = Array.isArray(engine.adapterReadiness?.missing)
        ? engine.adapterReadiness.missing
        : [];
      if (adapterDependencies.length) lines.push('محولات أو صلاحيات ناقصة: ' + adapterDependencies.join('، '));
      const requirements = Array.isArray(engine.requiredIntegrations)
        ? engine.requiredIntegrations.join('، ') || 'لا توجد تكاملات معلنة؛ يلزم استكمال عقد الجاهزية'
        : 'بيانات التكاملات المطلوبة غير موجودة';
      lines.push('المتطلبات المتبقية: ' + requirements);
    }
    lines.push('');
  }

  lines.push('هذا التقرير للقراءة فقط؛ لا يفعّل محركاً ولا يغيّر إعدادات أي مشروع.');
  return lines.join('\n').slice(0, 3900);
}

module.exports = { formatProductEngineAdminStatus };
