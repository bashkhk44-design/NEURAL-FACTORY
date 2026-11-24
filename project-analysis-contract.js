'use strict';

const PRIORITIES = new Set(['critical', 'high', 'medium', 'low']);
const SOURCE_FIELDS = new Set([
  'description', 'features', 'buttons', 'payments', 'languagesDesign', 'extra', 'clarifications'
]);

function cleanText(value, field, max = 2000) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('حقل تحليل مطلوب مفقود: ' + field);
  }
  return value.trim().slice(0, max);
}

function cleanList(value, field, normalize, max = 40) {
  if (!Array.isArray(value) || value.length > max) {
    throw new Error('قائمة تحليل غير صالحة: ' + field);
  }
  return value.map((item, index) => normalize(item, field + '[' + index + ']'));
}

function normalizeProjectAnalysis(raw, spec) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('يجب أن يعيد المحلل كائن JSON.');
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('المواصفات المعتمدة غير متاحة للتحقق.');
  }

  const confirmedRequirements = cleanList(raw.confirmedRequirements, 'confirmedRequirements', (item, field) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('متطلب غير صالح: ' + field);
    const sourceField = cleanText(item.sourceField, field + '.sourceField', 40);
    const sourceExists = sourceField === 'clarifications'
      ? Array.isArray(spec.clarifications) && spec.clarifications.some(item =>
          item && typeof item === 'object' && typeof item.question === 'string' &&
          typeof item.answer === 'string' && item.question.trim() && item.answer.trim())
      : typeof spec[sourceField] === 'string' && spec[sourceField].trim();
    if (!SOURCE_FIELDS.has(sourceField) || !sourceExists) {
      throw new Error('مرجع متطلب لا يطابق حقلاً معتمداً: ' + sourceField);
    }
    return {
      sourceField,
      statement: cleanText(item.statement, field + '.statement', 1200)
    };
  });
  if (!confirmedRequirements.length) throw new Error('لا توجد متطلبات مؤكدة مرتبطة بالمواصفات.');

  const normalizeTextList = (field, max = 40) => cleanList(raw[field], field, (item, label) => cleanText(item, label, 1200), max);
  const risks = cleanList(raw.risks, 'risks', (item, field) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('مخاطرة غير صالحة: ' + field);
    const severity = cleanText(item.severity, field + '.severity', 20).toLowerCase();
    if (!PRIORITIES.has(severity)) throw new Error('درجة خطورة غير صالحة: ' + severity);
    return {
      severity,
      issue: cleanText(item.issue, field + '.issue', 1200),
      mitigation: cleanText(item.mitigation, field + '.mitigation', 1200)
    };
  });
  const acceptanceTests = cleanList(raw.acceptanceTests, 'acceptanceTests', (item, field) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('اختبار قبول غير صالح: ' + field);
    return {
      scenario: cleanText(item.scenario, field + '.scenario', 700),
      expected: cleanText(item.expected, field + '.expected', 1000)
    };
  });
  if (!acceptanceTests.length) throw new Error('يجب أن يتضمن التحليل اختبار قبول واحداً على الأقل.');

  const openQuestions = cleanList(raw.openQuestions, 'openQuestions', (item, field) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('سؤال توضيحي غير صالح: ' + field);
    const priority = cleanText(item.priority, field + '.priority', 20).toLowerCase();
    if (!PRIORITIES.has(priority)) throw new Error('أولوية سؤال غير صالحة: ' + priority);
    return {
      priority,
      question: cleanText(item.question, field + '.question', 1000),
      reason: cleanText(item.reason, field + '.reason', 1000)
    };
  }, 30);

  const result = {
    schemaVersion: 1,
    summary: cleanText(raw.summary, 'summary', 2000),
    confirmedRequirements,
    modules: normalizeTextList('modules'),
    rolesAndPermissions: normalizeTextList('rolesAndPermissions'),
    conversationFlows: normalizeTextList('conversationFlows'),
    dataRequirements: normalizeTextList('dataRequirements'),
    integrations: normalizeTextList('integrations'),
    securityControls: normalizeTextList('securityControls'),
    risks,
    acceptanceTests,
    openQuestions
  };

  const blockingQuestions = openQuestions.filter(item => ['critical', 'high'].includes(item.priority));
  const criticalRisks = risks.filter(item => ['critical', 'high'].includes(item.severity));
  for (const risk of criticalRisks) {
    const riskReference = risk.issue.trim().slice(0, 80);
    const alreadyAsked = blockingQuestions.some(item =>
      item.question.includes(riskReference) || item.reason.includes(riskReference)
    );
    if (alreadyAsked || blockingQuestions.length >= 30) continue;
    const question = (
      'هل توافق على معالجة هذا الخطر قبل التصميم؟\\n' +
      'الخطر: ' + risk.issue.slice(0, 300) + '\\n' +
      'المعالجة المقترحة: ' + risk.mitigation.slice(0, 300) + '\\n' +
      'إذا لم توافق، اكتب التعديل المطلوب.'
    ).slice(0, 1000);
    const clarification = {
      priority: risk.severity,
      question,
      reason: ('هذا الخطر مصنف ' + risk.severity + ' ويجب حسمه قبل التصميم: ' + risk.issue).slice(0, 1000)
    };
    openQuestions.push(clarification);
    blockingQuestions.push(clarification);
  }
  result.openQuestions = openQuestions;
  result.readiness = blockingQuestions.length || criticalRisks.length
    ? 'needs_clarification'
    : 'ready_for_design';
  result.blockingQuestions = blockingQuestions;
  return result;
}

function renderProjectAnalysis(analysis) {
  const lines = [
    'تقرير AI ANALYST',
    '',
    'الملخص:',
    analysis.summary,
    '',
    'المتطلبات المؤكدة:',
    ...analysis.confirmedRequirements.map(item => '- [' + item.sourceField + '] ' + item.statement),
    '',
    'الوحدات المطلوبة:',
    ...analysis.modules.map(item => '- ' + item),
    '',
    'الأدوار والصلاحيات:',
    ...analysis.rolesAndPermissions.map(item => '- ' + item),
    '',
    'تدفقات المحادثة:',
    ...analysis.conversationFlows.map(item => '- ' + item),
    '',
    'البيانات المطلوبة:',
    ...analysis.dataRequirements.map(item => '- ' + item),
    '',
    'التكاملات:',
    ...analysis.integrations.map(item => '- ' + item),
    '',
    'الأمان:',
    ...analysis.securityControls.map(item => '- ' + item),
    '',
    'المخاطر:',
    ...analysis.risks.map(item => '- [' + item.severity + '] ' + item.issue + ' — المعالجة: ' + item.mitigation),
    '',
    'اختبارات القبول:',
    ...analysis.acceptanceTests.map((item, index) => (index + 1) + '. ' + item.scenario + ' — المتوقع: ' + item.expected),
    '',
    'الأسئلة المفتوحة:',
    ...(analysis.openQuestions.length
      ? analysis.openQuestions.map(item => '- [' + item.priority + '] ' + item.question + ' — السبب: ' + item.reason)
      : ['لا توجد أسئلة مفتوحة.']),
    '',
    'قرار الجاهزية: ' + (analysis.readiness === 'ready_for_design' ? 'جاهز للتصميم' : 'يحتاج توضيحاً قبل التصميم')
  ];
  return lines.join('\n').slice(0, 20000);
}

module.exports = { normalizeProjectAnalysis, renderProjectAnalysis };
