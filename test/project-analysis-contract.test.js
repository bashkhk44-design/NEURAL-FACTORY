'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeProjectAnalysis } = require('../project-analysis-contract');

function validInput(overrides = {}) {
  return {
    summary: 'متجر يعرض المنتجات ويستقبل الطلبات.',
    confirmedRequirements: [
      { sourceField: 'description', statement: 'إنشاء متجر لعرض المنتجات.' },
      { sourceField: 'features', statement: 'استقبال طلبات العملاء.' }
    ],
    modules: ['كتالوج المنتجات', 'إدارة الطلبات'],
    rolesAndPermissions: ['العميل يتصفح ويطلب'],
    conversationFlows: ['عرض المنتجات ثم إنشاء الطلب'],
    dataRequirements: ['بيانات المنتجات والأسعار من إدخال المشرف'],
    integrations: ['لا يوجد تكامل خارجي مؤكد'],
    securityControls: ['عزل بيانات كل مشروع'],
    risks: [],
    acceptanceTests: [
      { scenario: 'عميل يفتح قائمة المنتجات', expected: 'تظهر منتجات المشروع فقط' }
    ],
    openQuestions: [],
    ...overrides
  };
}

const spec = {
  description: 'متجر إلكتروني',
  features: 'عرض المنتجات واستقبال الطلبات'
};

test('structured analyst report is normalized and ready only with no blocking gaps', () => {
  const result = normalizeProjectAnalysis(validInput(), spec);
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.readiness, 'ready_for_design');
  assert.equal(result.confirmedRequirements.length, 2);
  assert.equal(result.acceptanceTests.length, 1);
});

test('critical and high priority questions block the design stage', () => {
  for (const priority of ['critical', 'high']) {
    const result = normalizeProjectAnalysis(validInput({
      openQuestions: [{
        priority,
        question: 'من يملك مصدر بيانات المنتجات؟',
        reason: 'لا يمكن تحديد مصدر الكتالوج قبل الحسم.'
      }]
    }), spec);
    assert.equal(result.readiness, 'needs_clarification');
    assert.equal(result.blockingQuestions.length, 1);
  }
});

test('critical and high risks create customer clarification prompts even when the model returns no open questions', () => {
  const result = normalizeProjectAnalysis(validInput({
    risks: [
      { severity: 'critical', issue: 'لا توجد سياسة لحماية بيانات العملاء.', mitigation: 'اعتماد صلاحيات وصول وتشفير للبيانات.' },
      { severity: 'high', issue: 'لا توجد آلية نسخ احتياطي.', mitigation: 'إضافة نسخ احتياطي مجدول واختبار الاستعادة.' }
    ]
  }), spec);
  assert.equal(result.readiness, 'needs_clarification');
  assert.equal(result.blockingQuestions.length, 2);
  assert.match(result.blockingQuestions[0].question, /سياسة لحماية بيانات العملاء/);
  assert.match(result.blockingQuestions[0].question, /تشفير للبيانات/);
  assert.equal(result.openQuestions.length, 2);
});

test('does not duplicate a risk already covered by a blocking question', () => {
  const result = normalizeProjectAnalysis(validInput({
    risks: [{ severity: 'high', issue: 'لا توجد سياسة لحماية بيانات العملاء.', mitigation: 'اعتماد تشفير للبيانات.' }],
    openQuestions: [{
      priority: 'high',
      question: 'كيف ستحمون بيانات العملاء؟',
      reason: 'لا توجد سياسة لحماية بيانات العملاء.'
    }]
  }), spec);
  assert.equal(result.blockingQuestions.length, 1);
});

test('medium and low priority questions do not block design readiness', () => {
  const result = normalizeProjectAnalysis(validInput({
    openQuestions: [{
      priority: 'medium',
      question: 'هل تفضل لوناً معيناً؟',
      reason: 'تفصيل تجميلي غير مانع.'
    }]
  }), spec);
  assert.equal(result.readiness, 'ready_for_design');
  assert.equal(result.openQuestions.length, 1);
});

test('approved clarification answers can be cited as confirmed requirements', () => {
  const clarifiedSpec = {
    ...spec,
    clarifications: [{
      question: 'هل يحتاج المتجر إلى توصيل؟',
      answer: 'نعم، داخل المدينة.'
    }]
  };
  const result = normalizeProjectAnalysis(validInput({
    confirmedRequirements: [
      { sourceField: 'clarifications', statement: 'يدعم المتجر التوصيل داخل المدينة.' }
    ]
  }), clarifiedSpec);
  assert.equal(result.confirmedRequirements[0].sourceField, 'clarifications');
});

test('analysis cannot cite empty or malformed clarification records', () => {
  for (const clarifications of [[], [{ question: 'سؤال بلا جواب', answer: ' ' }]]) {
    assert.throws(() => normalizeProjectAnalysis(validInput({
      confirmedRequirements: [
        { sourceField: 'clarifications', statement: 'متطلب غير مثبت.' }
      ]
    }), { ...spec, clarifications }), /لا يطابق حقلاً معتمداً/);
  }
});

test('analysis cannot cite a field absent from the approved specification', () => {
  assert.throws(() => normalizeProjectAnalysis(validInput({
    confirmedRequirements: [
      { sourceField: 'payments', statement: 'دفع إلكتروني إلزامي' }
    ]
  }), spec), /لا يطابق حقلاً معتمداً/);
});

test('analysis rejects missing acceptance tests', () => {
  assert.throws(() => normalizeProjectAnalysis(validInput({
    acceptanceTests: []
  }), spec), /اختبار قبول واحد/);
});

test('analysis rejects unknown risk severity and malformed questions', () => {
  assert.throws(() => normalizeProjectAnalysis(validInput({
    risks: [{ severity: 'urgent', issue: 'خطر', mitigation: 'معالجة' }]
  }), spec), /درجة خطورة غير صالحة/);
  assert.throws(() => normalizeProjectAnalysis(validInput({
    openQuestions: [{ priority: 'critical', question: 'سؤال بلا سبب' }]
  }), spec), /reason/);
});

test('analysis refuses an empty or non-object report', () => {
  assert.throws(() => normalizeProjectAnalysis(null, spec), /كائن JSON/);
  assert.throws(() => normalizeProjectAnalysis(validInput(), null), /المواصفات المعتمدة/);
});
