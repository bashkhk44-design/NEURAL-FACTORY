'use strict';

const { projectCustomerOutput } = require('./product-engine-customer-projections');

const STATUS_PATHS = Object.freeze([
  ['status'],
  ['order', 'status'],
  ['request', 'status'],
  ['reservation', 'status'],
  ['payment', 'status'],
  ['ticket', 'status'],
  ['record', 'status'],
  ['access', 'status']
]);

const SUCCESS = new Set([
  'completed', 'confirmed', 'reserved', 'approved', 'paid',
  'answered', 'cancelled', 'canceled', 'refunded', 'delivered', 'authorized'
]);
const REJECTED = new Set(['rejected', 'declined', 'refund_rejected', 'cancellation_rejected']);
const FAILED = new Set(['failed', 'error', 'expired', 'out_of_stock', 'authorization_failed', 'payment_failed']);
const NEEDS_ACTION = new Set([
  'awaiting_payment', 'payment_pending', 'awaiting_customer', 'customer_action_required',
  'pending', 'processing', 'quoting', 'quoted', 'submitted', 'created',
  'open', 'awaiting_confirmation', 'spec_submitted', 'collecting_requirements', 'options_presented', 'customer_approved'
]);

const LABELS = Object.freeze({
  completed: 'مكتمل',
  confirmed: 'مؤكد',
  reserved: 'تم الحجز',
  approved: 'تمت الموافقة',
  paid: 'مدفوع',
  quoted: 'تم إعداد عرض السعر',
  submitted: 'تم الإرسال',
  created: 'تم الإنشاء',
  open: 'مفتوح',
  answered: 'تمت الإجابة',
  cancelled: 'ملغي',
  canceled: 'ملغي',
  refunded: 'تم رد المبلغ',
  delivered: 'تم التسليم',
  authorized: 'تم التحقق من صلاحية الوصول',
  authorization_failed: 'تعذر التحقق من صلاحية الوصول',
  refund_rejected: 'رُفض طلب الاسترداد',
  cancellation_rejected: 'رُفض طلب الإلغاء',
  rejected: 'مرفوض',
  declined: 'غير مقبول',
  failed: 'فشل',
  error: 'خطأ في التنفيذ',
  expired: 'انتهت الصلاحية',
  out_of_stock: 'المنتج غير متوفر',
  awaiting_payment: 'بانتظار الدفع',
  payment_pending: 'عملية الدفع قيد التحقق',
  payment_failed: 'فشلت عملية الدفع',
  awaiting_customer: 'بانتظار ردك',
  customer_action_required: 'يتطلب إجراءً منك',
  pending: 'قيد المعالجة',
  processing: 'قيد المعالجة',
  quoting: 'جارٍ إعداد عرض السعر',
  awaiting_confirmation: 'بانتظار التأكيد',
  spec_submitted: 'بانتظار مراجعة المواصفات',
  collecting_requirements: 'جارٍ جمع المتطلبات',
  options_presented: 'خيارات المزود جاهزة للمراجعة',
  customer_approved: 'وافق العميل؛ لم يتم ربط المزود بعد'
});

function findStatus(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  for (const path of STATUS_PATHS) {
    let value = result;
    for (const key of path) value = value && typeof value === 'object' ? value[key] : undefined;
    if (typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value)) {
      return value;
    }
  }
  return null;
}

function formatProductEngineResultNotification({ result, record, event } = {}) {
  if ((event?.productKey === 'payments' || event?.productKey === 'store') && event.action === 'create_payment') {
    result = projectCustomerOutput(event.productKey, event.action, result);
  } else if (event?.productKey === 'media' && event.action === 'request_access') {
    result = projectCustomerOutput(event.productKey, event.action, result);
  } else if (event?.productKey === 'support' && ['open_ticket', 'list_tickets', 'get_ticket', 'reply'].includes(event.action)) {
    result = projectCustomerOutput(event.productKey, event.action, result);
  }
  const status = findStatus(result);
  let outcome = 'needs_customer_action';
  let message = 'تم تسجيل طلبك، لكن لم نتأكد بعد من نتيجته النهائية. يمكنك متابعة حالته من البوت.';

  if (status && SUCCESS.has(status)) {
    outcome = 'succeeded';
    message = 'تمت معالجة طلبك. الحالة الحالية: ' + (LABELS[status] || 'تمت المعالجة') + '.';
  } else if (status && REJECTED.has(status)) {
    outcome = 'rejected';
    message = 'لم تتم الموافقة على طلبك. الحالة الحالية: ' + (LABELS[status] || 'مرفوض') + '.';
  } else if (status && FAILED.has(status)) {
    outcome = 'failed';
    message = 'تعذر إكمال طلبك. الحالة الحالية: ' + (LABELS[status] || 'تعذر التنفيذ') + '.';
  } else if (status && NEEDS_ACTION.has(status)) {
    message = 'طلبك يحتاج إلى متابعة. الحالة الحالية: ' + (LABELS[status] || 'قيد المتابعة') + '.';
  }

  if (event?.productKey === 'store' && event.action === 'request_checkout_quote' &&
      result?.order?.status === 'quoted' &&
      /^\d{1,20}$/.test(String(result.order.id || ''))) {
    outcome = 'needs_customer_action';
    message = 'تم إعداد عرض السعر. رقم الطلب: ' + String(result.order.id) +
      '. لمتابعة الشراء أرسل /confirm ' + String(result.order.id) + '.';
  }

  if (status === 'awaiting_payment' &&
      result?.product_key === 'store' &&
      result?.record_type === 'store_order' &&
      /^\d{1,20}$/.test(String(result?.id || ''))) {
    message += '\nرقم الطلب: ' + String(result.id) +
      '. لإتمام الدفع أرسل /pay ' + String(result.id) + '.';
  }

  const checkoutUrl = result?.payment?.result?.checkoutUrl;
  if (status === 'pending' && typeof checkoutUrl === 'string' && checkoutUrl.length <= 2000) {
    try {
      const parsed = new URL(checkoutUrl);
      if (parsed.protocol === 'https:' && parsed.hostname && !parsed.username && !parsed.password) {
        message += '\nرابط إتمام الدفع: ' + parsed.toString();
      }
    } catch (_) {}
  }

  if (event?.productKey === 'media' && event.action === 'search_catalog') {
    const items = Array.isArray(result) ? result.slice(0, 10) : [];
    outcome = 'succeeded';
    if (!items.length) {
      message = 'لم نعثر على عناصر متاحة ضمن حقوق الاستخدام المعتمدة لهذه المنطقة.';
    } else {
      const lines = items.map(item => {
        const title = String(item?.title || 'عنصر وسائط').slice(0, 120);
        const kind = String(item?.kind || 'other').slice(0, 24);
        const itemId = String(item?.itemId || '').slice(0, 100);
        const sourceName = String(item?.sourceName || '').slice(0, 80);
        return '• ' + title + ' (' + kind + ')' +
          (sourceName ? ' — المصدر: ' + sourceName : '') +
          (itemId ? ' — الرمز: ' + itemId : '');
      });
      message = 'نتائج البحث المتاحة وفق حقوق الاستخدام:';
      if (lines.length) message += '\n' + lines.join('\n');
      if (result.length > items.length) message += '\nتم عرض أول ' + items.length + ' نتائج فقط.';
      message += '\nلعرض التفاصيل أرسل /media-details متبوعاً برمز العنصر، ولطلب الوصول أرسل /media-access متبوعاً برمزه.';
    }
  }

  if (event?.productKey === 'media' && event.action === 'view_details') {
    outcome = 'succeeded';
    const item = result && typeof result === 'object' && !Array.isArray(result) ? result : {};
    const title = String(item.title || 'عنصر وسائط').slice(0, 160);
    const itemId = String(item.itemId || '').slice(0, 100);
    const kind = String(item.kind || 'other').slice(0, 24);
    const sourceName = String(item.sourceName || '').slice(0, 100);
    const summary = String(item.summary || '').slice(0, 700);
    const accessType = item.accessType === 'paid' ? 'مدفوع' : 'مجاني';
    message = 'تفاصيل العنصر: ' + title +
      '\nالنوع: ' + kind +
      '\nالمصدر: ' + (sourceName || 'غير محدد') +
      '\nنوع الوصول: ' + accessType +
      (summary ? '\nالوصف: ' + summary : '') +
      (itemId ? '\nلطلب الوصول أرسل /media-access ' + itemId + '.' : '');
  }


  if (event?.productKey === 'media' && event.action === 'request_provider_options') {
    const request = result?.request;
    const options = Array.isArray(request?.result?.options) ? request.result.options.slice(0, 10) : [];
    outcome = 'needs_customer_action';
    if (!options.length) {
      message = 'لم تتوفر خيارات مزود مطابقة حالياً. لم يتم ربط أي مزود.';
    } else {
      const lines = options.map(option => {
        const amount = Number.isSafeInteger(option?.amountMinor) ? option.amountMinor : null;
        const currency = /^[A-Z]{3}$/.test(String(option?.currency || '')) ? option.currency : '';
        const price = amount === null ? 'السعر غير متاح' : amount + ' ' + currency + ' (وحدة صغرى)';
        return '• ' + String(option?.optionId || '').slice(0, 80) + ' — ' +
          String(option?.providerName || 'مزود').slice(0, 100) + ' — ' + price +
          (option?.priceUnit ? ' / ' + String(option.priceUnit).slice(0, 40) : '') +
          (option?.expiresAt ? ' — صالح حتى ' + String(option.expiresAt).slice(0, 32) : '');
      });
      message = 'وجد المصنع خيارات مزود خارجية. هذه عروض فقط ولا يتم الربط تلقائياً:' +
        '\n' + lines.join('\n') +
        '\nرقم الطلب: ' + String(request.id || '') +
        '\nللموافقة الصريحة أرسل /engine media approve_provider_option ثم أدخل رقم الطلب ورمز الخيار وأكد الموافقة.';
    }
  }

  if (event?.productKey === 'media' && event.action === 'approve_provider_option') {
    const request = result?.request;
    if (request?.status === 'customer_approved' && request?.result?.providerBindingCreated === false) {
      outcome = 'needs_customer_action';
      message = 'تم تسجيل موافقتك على خيار المزود. لم يتم ربط حساب أو تفعيل مزود؛ يلزم إجراء ربط منفصل ومصرّح به.';
    }
  }

  if (event?.productKey === 'media' && event.action === 'request_access') {
    const access = result?.access;
    const accessResult = access?.result;
    const accessUrl = typeof accessResult?.accessUrl === 'string' ? accessResult.accessUrl : '';
    const expiresAt = typeof accessResult?.expiresAt === 'string' ? accessResult.expiresAt : '';
    let safeUrl = null;
    try {
      const parsed = new URL(accessUrl);
      if (parsed.protocol === 'https:' && parsed.hostname && !parsed.username && !parsed.password &&
          parsed.toString().length <= 2000) safeUrl = parsed.toString();
    } catch (_) {}
    if (access?.status === 'authorized' && accessResult?.accessType !== 'paid' &&
        safeUrl && Number.isFinite(Date.parse(expiresAt)) && Date.parse(expiresAt) > Date.now()) {
      outcome = 'succeeded';
      message = 'تم التحقق من حقوق الوصول وإصدار رابط مؤقت للعنصر.' +
        '\nرابط الوصول: ' + safeUrl +
        '\nصالح حتى: ' + new Date(expiresAt).toISOString();
    } else {
      outcome = 'failed';
      message = 'لم يتم إصدار رابط وصول. تحقق من صلاحية الحقوق أو من اكتمال الدفع إذا كان المحتوى مدفوعاً.';
    }
  }

  if (event?.productKey === 'booking' && event.action === 'search_availability') {
    const slots = projectCustomerOutput('booking', 'search_availability', result).slice(0, 10);
    outcome = 'succeeded';
    if (!slots.length) {
      message = 'لا توجد مواعيد متاحة ضمن الفترة المحددة حالياً.';
    } else {
      const lines = slots.map(slot => {
        const slotId = String(slot?.slotId || '').slice(0, 100);
        const startsAt = typeof slot?.startsAt === 'string' && Number.isFinite(Date.parse(slot.startsAt))
          ? new Date(slot.startsAt).toISOString() : '';
        const endsAt = typeof slot?.endsAt === 'string' && Number.isFinite(Date.parse(slot.endsAt))
          ? new Date(slot.endsAt).toISOString() : '';
        const amount = Number(slot?.amountMinor);
        const currency = String(slot?.currency || '').slice(0, 3);
        const price = Number.isSafeInteger(amount) && amount >= 0 && /^[A-Z]{3}$/.test(currency)
          ? ' — السعر: ' + amount + ' ' + currency : '';
        return '• الموعد: ' + startsAt + (endsAt ? ' إلى ' + endsAt : '') +
          (slotId ? ' — الرمز: ' + slotId : '') + price;
      });
      message = 'المواعيد المتاحة:' + '\n' + lines.join('\n');
      if (result.length > slots.length) message += '\nتم عرض أول ' + slots.length + ' مواعيد فقط.';
    }
  }

  if (event?.productKey === 'restaurant' && event.action === 'browse_menu') {
    const items = Array.isArray(result) ? result.slice(0, 20) : [];
    outcome = 'succeeded';
    if (!items.length) {
      message = 'لا توجد أصناف متاحة مطابقة لبحثك حالياً.';
    } else {
      const lines = items.map(item => {
        const title = String(item?.title || item?.itemId || 'صنف').slice(0, 120);
        const itemId = String(item?.itemId || '').slice(0, 80);
        const amount = Number(item?.priceMinor);
        const currency = String(item?.currency || '').slice(0, 3);
        const price = Number.isSafeInteger(amount) && amount >= 0 && /^[A-Z]{3}$/.test(currency)
          ? ' — السعر: ' + amount + ' ' + currency : '';
        return '• ' + title + (itemId ? ' — الرمز: ' + itemId : '') + price +
          (item?.available === true ? ' — متاح' : ' — غير متاح حالياً');
      });
      message = 'قائمة الطعام المتاحة:' + '\n' + lines.join('\n');
      if (result.length > items.length) message += '\nتم عرض أول ' + items.length + ' أصناف فقط.';
    }
  }

  if (event?.productKey === 'store' && event.action === 'browse_products') {
    const items = Array.isArray(result) ? result.slice(0, 20) : [];
    outcome = 'succeeded';
    if (!items.length) {
      message = 'لم نعثر على منتجات مطابقة لبحثك حالياً.';
    } else {
      const lines = items.map(item => {
        const title = String(item?.title || item?.productId || 'منتج').slice(0, 120);
        const productId = String(item?.productId || '').slice(0, 80);
        const amount = Number(item?.priceMinor);
        const currency = String(item?.currency || '').slice(0, 3);
        const price = Number.isSafeInteger(amount) && amount >= 0 && /^[A-Z]{3}$/.test(currency)
          ? ' — السعر: ' + amount + ' ' + currency : '';
        return '• ' + title + (productId ? ' — الرمز: ' + productId : '') + price +
          (item?.inStock === true ? ' — متوفر' : ' — غير متوفر حالياً');
      });
      message = 'المنتجات المتاحة في متجرك:' + '\n' + lines.join('\n');
      if (result.length > items.length) message += '\nتم عرض أول ' + items.length + ' منتجات فقط.';
    }
  }

  if (event?.productKey === 'store' && event.action === 'view_cart') {
    const projectedCart = projectCustomerOutput('store', 'view_cart', result);
    const items = projectedCart.items;
    outcome = 'succeeded';
    if (!items.length) {
      message = 'سلتك فارغة حالياً. تصفح المنتجات وأضف ما تريد شراءه.';
    } else {
      const lines = items.slice(0, 20).map(item => {
        const title = String(item?.title || item?.productId || 'منتج').slice(0, 120);
        const quantity = Number(item?.quantity);
        return '• ' + title + ' × ' + (Number.isInteger(quantity) && quantity > 0 ? quantity : '?') +
          (item?.unavailable === true ? ' — لم يعد متاحاً' : '');
      });
      message = 'محتويات سلتك:\n' + lines.join('\n');
    }
  } else if (event?.productKey === 'store' && event.action === 'add_to_cart') {
    outcome = 'succeeded';
    message = 'تم تحديث سلتك وحفظ الكمية المطلوبة.';
  } else if (event?.productKey === 'store' && event.action === 'remove_from_cart') {
    outcome = 'succeeded';
    message = 'تم حذف المنتج من سلتك وتحديثها.';
  }

  const dispatchId = String(record?.id || '');
  if (!/^\d{1,20}$/.test(dispatchId)) throw new TypeError('A trusted dispatch record ID is required');
  const correlationId = event?.correlationId || 'dispatch:' + dispatchId;
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(correlationId)) {
    throw new TypeError('A valid result correlationId is required');
  }
  return Object.freeze({
    notificationKind: 'execution_result',
    payload: Object.freeze({
      resultId: 'dispatch-' + dispatchId,
      status: outcome,
      message,
      correlationId
    })
  });
}

module.exports = { findStatus, formatProductEngineResultNotification };
