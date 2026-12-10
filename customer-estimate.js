'use strict';

const MAX_CONTINGENCY_PERCENT = 50;
const MAX_LINE_ITEMS = 200;

function finiteNonNegative(value, field) {
  if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) {
    throw new TypeError(field + ' must be a finite non-negative number.');
  }
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new TypeError(field + ' must be a finite non-negative number.');
  return number;
}

function normalizeLineItem(item, index) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) throw new TypeError('Cost item ' + index + ' must be an object.');
  if (!['confirmed', 'estimated'].includes(item.basis)) throw new TypeError('Cost item ' + index + ' basis must be confirmed or estimated.');
  const label = String(item.label || '').trim().slice(0, 180);
  const category = String(item.category || '').trim().slice(0, 60);
  const evidence = String(item.evidence || '').trim().slice(0, 500);
  const unit = String(item.unit || '').trim().slice(0, 40);
  if (!label || !category || !unit || !evidence) throw new TypeError('Cost items require label, category, unit, and evidence.');
  const quantity = finiteNonNegative(item.quantity, 'quantity');
  const unitCostUsd = finiteNonNegative(item.unitCostUsd, 'unitCostUsd');
  return Object.freeze({
    id: String(item.id || 'cost-' + (index + 1)).slice(0, 80),
    label, category, basis: item.basis, unit, quantity, unitCostUsd, evidence,
    confidence: item.confidence == null ? null : String(item.confidence).slice(0, 40),
    totalUsd: Number((quantity * unitCostUsd).toFixed(8))
  });
}

function normalizePhase(phase, index) {
  if (!phase || typeof phase !== 'object' || Array.isArray(phase)) throw new TypeError('Phase ' + index + ' must be an object.');
  const name = String(phase.name || '').trim().slice(0, 120);
  if (!name) throw new TypeError('Every phase requires a name.');
  const minDays = finiteNonNegative(phase.minDays, 'minDays');
  const maxDays = finiteNonNegative(phase.maxDays, 'maxDays');
  if (maxDays < minDays) throw new RangeError('Phase maxDays cannot be below minDays.');
  return Object.freeze({
    name, minDays, maxDays,
    basis: phase.basis === 'confirmed' ? 'confirmed' : 'estimated',
    dependencies: Object.freeze(Array.isArray(phase.dependencies)
      ? phase.dependencies.filter(x => typeof x === 'string').map(x => x.slice(0, 120)).slice(0, 30) : [])
  });
}

function normalizeAiUsage(entries = []) {
  if (!Array.isArray(entries)) throw new TypeError('aiUsage must be an array.');
  const pricedItems = [];
  const unpricedItems = [];
  for (const [index, entry] of entries.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new TypeError('AI usage item ' + index + ' must be an object.');
    const provider = String(entry.provider || '').trim().slice(0, 80);
    const model = String(entry.model || '').trim().slice(0, 120);
    if (!provider || !model) throw new TypeError('AI usage requires provider and model.');
    const inputTokens = finiteNonNegative(entry.inputTokens, 'inputTokens');
    const outputTokens = finiteNonNegative(entry.outputTokens, 'outputTokens');
    const key = provider + '/' + model;
    if (entry.inputPerMillionUsd == null || entry.outputPerMillionUsd == null) {
      unpricedItems.push('AI usage price: ' + key);
      continue;
    }
    const inputRate = finiteNonNegative(entry.inputPerMillionUsd, 'inputPerMillionUsd');
    const outputRate = finiteNonNegative(entry.outputPerMillionUsd, 'outputPerMillionUsd');
    const total = (inputTokens * inputRate + outputTokens * outputRate) / 1000000;
    pricedItems.push({
      id: 'ai-usage-' + (index + 1), label: 'AI usage – ' + key, category: 'ai_usage',
      basis: entry.pricingBasis === 'confirmed' ? 'confirmed' : 'estimated',
      unit: 'token batch', quantity: 1, unitCostUsd: total,
      evidence: String(entry.evidence || 'Caller-supplied token volume and provider/model rate').slice(0, 500),
      confidence: entry.confidence == null ? null : String(entry.confidence).slice(0, 40)
    });
  }
  return { pricedItems, unpricedItems };
}

function createCustomerEstimate(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Estimate input must be an object.');
  if (input.costItems !== undefined && !Array.isArray(input.costItems)) throw new TypeError('costItems must be an array.');
  if (input.phases !== undefined && !Array.isArray(input.phases)) throw new TypeError('phases must be an array.');
  if (input.unpricedItems !== undefined && !Array.isArray(input.unpricedItems)) throw new TypeError('unpricedItems must be an array.');
  if (input.aiUsage !== undefined && !Array.isArray(input.aiUsage)) throw new TypeError('aiUsage must be an array.');
  if (input.confirmedRequirements !== undefined && !Array.isArray(input.confirmedRequirements)) throw new TypeError('confirmedRequirements must be an array.');
  const costItemsInput = input.costItems === undefined ? [] : input.costItems;
  const phasesInput = input.phases === undefined ? [] : input.phases;
  const confirmedRequirements = (input.confirmedRequirements === undefined ? [] : input.confirmedRequirements)
    .filter(value => typeof value === 'string').map(value => value.trim().slice(0, 300)).filter(Boolean);
  const scopeSummary = String(input.scopeSummary || '').trim().slice(0, 2000);
  if (costItemsInput.length > MAX_LINE_ITEMS) throw new RangeError('Too many cost items.');
  const ai = normalizeAiUsage(input.aiUsage === undefined ? [] : input.aiUsage);
  const costItems = [...costItemsInput, ...ai.pricedItems].map(normalizeLineItem);
  const phases = phasesInput.map(normalizePhase);
  const unresolvedCriticalQuestions = finiteNonNegative(
    input.unresolvedCriticalQuestions === undefined ? 0 : input.unresolvedCriticalQuestions,
    'unresolvedCriticalQuestions'
  );
  const unpricedItems = [
    ...(input.unpricedItems === undefined ? [] : input.unpricedItems.filter(x => typeof x === 'string').map(x => x.trim().slice(0, 180)).filter(Boolean)),
    ...ai.unpricedItems
  ].slice(0, MAX_LINE_ITEMS);
  const costCoverageComplete = input.costCoverageComplete === true;
  const contingencyPercent = finiteNonNegative(
    input.contingencyPercent === undefined ? 0 : input.contingencyPercent,
    'contingencyPercent'
  );
  if (contingencyPercent > MAX_CONTINGENCY_PERCENT) throw new RangeError('contingencyPercent cannot exceed ' + MAX_CONTINGENCY_PERCENT + '.');

  const confirmedCostUsd = Number(costItems.filter(x => x.basis === 'confirmed').reduce((sum, x) => sum + x.totalUsd, 0).toFixed(8));
  const estimatedCostUsd = Number(costItems.filter(x => x.basis === 'estimated').reduce((sum, x) => sum + x.totalUsd, 0).toFixed(8));
  const subtotalUsd = Number((confirmedCostUsd + estimatedCostUsd).toFixed(8));
  const contingencyUsd = Number((subtotalUsd * contingencyPercent / 100).toFixed(8));
  const totalUsd = Number((subtotalUsd + contingencyUsd).toFixed(8));
  const duration = phases.length ? {
    minDays: Number(phases.reduce((sum, x) => sum + x.minDays, 0).toFixed(2)),
    maxDays: Number(phases.reduce((sum, x) => sum + x.maxDays, 0).toFixed(2)),
    basis: phases.every(x => x.basis === 'confirmed') ? 'confirmed' : 'estimated',
    schedulingAssumption: 'sequential'
  } : null;
  const status = unresolvedCriticalQuestions > 0 || unpricedItems.length > 0 || !phases.length || costItems.length === 0 || !costCoverageComplete || !scopeSummary || !confirmedRequirements.length
    ? 'needs_inputs' : 'ready_for_customer_review';

  return Object.freeze({
    schemaVersion: 1, status, currency: 'USD',
    customerApprovalAllowed: status === 'ready_for_customer_review',
    scopeSummary,
    confirmedRequirements: Object.freeze(confirmedRequirements.slice(0, 100)),
    unresolvedCriticalQuestions, costCoverageComplete,
    unpricedItems: Object.freeze(unpricedItems),
    phases: Object.freeze(phases), duration,
    costs: Object.freeze({
      items: Object.freeze(costItems), confirmedUsd: confirmedCostUsd, estimatedUsd: estimatedCostUsd,
      subtotalUsd, contingencyPercent, contingencyUsd, totalUsd
    }),
    assumptions: Object.freeze(Array.isArray(input.assumptions)
      ? input.assumptions.filter(x => typeof x === 'string').map(x => x.slice(0, 400)).slice(0, 100) : []),
    exclusions: Object.freeze(Array.isArray(input.exclusions)
      ? input.exclusions.filter(x => typeof x === 'string').map(x => x.slice(0, 400)).slice(0, 100) : []),
    generatedAt: input.generatedAt == null ? null : String(input.generatedAt)
  });
}


function createCustomerEstimateFromAnalysis({ analysis, estimateInputs = {} } = {}) {
  if (!analysis || typeof analysis !== 'object' || Array.isArray(analysis) ||
      !analysis.structured || typeof analysis.structured !== 'object' ||
      !analysis.orchestrationPlan || typeof analysis.orchestrationPlan !== 'object') {
    throw new TypeError('A completed project analysis with an orchestration plan is required.');
  }
  const plan = analysis.orchestrationPlan;
  if (plan.mode !== 'dry_run' || plan.dispatchAllowed !== false) {
    throw new TypeError('Customer estimates require a planning-only orchestration assessment.');
  }
  const structured = analysis.structured;
  const confirmedRequirements = Array.isArray(structured.confirmedRequirements)
    ? structured.confirmedRequirements.map(item => item && item.statement).filter(value => typeof value === 'string' && value.trim())
    : [];
  if (!confirmedRequirements.length) throw new TypeError('Project analysis must contain confirmed requirements.');
  const questions = Array.isArray(structured.blockingQuestions)
    ? structured.blockingQuestions
    : (Array.isArray(structured.openQuestions) ? structured.openQuestions : []);
  const unresolvedCriticalQuestions = questions.filter(item =>
    item && ['critical', 'high'].includes(String(item.priority || '').toLowerCase())
  ).length;
  return createCustomerEstimate({
    ...estimateInputs,
    scopeSummary: structured.summary,
    confirmedRequirements,
    unresolvedCriticalQuestions
  });
}

function renderCustomerEstimate(estimate) {
  if (!estimate || estimate.schemaVersion !== 1) throw new TypeError('A version 1 customer estimate is required.');
  const money = value => '$' + Number(value).toFixed(2);
  const lines = [
    'تقدير المشروع (ليس فاتورة):',
    'العملة: USD',
    'الحالة: ' + estimate.status,
    'النطاق: ' + (estimate.scopeSummary || 'لم يحدد بعد'),
    'المدة الإجمالية: ' + (estimate.duration
      ? estimate.duration.minDays + '–' + estimate.duration.maxDays + ' يوم (' + estimate.duration.basis + ', ' + estimate.duration.schedulingAssumption + ')'
      : 'غير متاحة'),
    'تكلفة مؤكدة: ' + money(estimate.costs.confirmedUsd),
    'تكلفة تقديرية: ' + money(estimate.costs.estimatedUsd),
    'المجموع قبل الاحتياط: ' + money(estimate.costs.subtotalUsd),
    'الاحتياط: ' + estimate.costs.contingencyPercent + '% (' + money(estimate.costs.contingencyUsd) + ')',
    'الإجمالي التقديري: ' + money(estimate.costs.totalUsd),
    'السماح بطلب موافقة العميل: ' + (estimate.customerApprovalAllowed ? 'نعم، بعد مراجعة التفاصيل' : 'لا، توجد مدخلات ناقصة')
  ];

  if (estimate.confirmedRequirements.length) {
    lines.push('المتطلبات المؤكدة:');
    for (const requirement of estimate.confirmedRequirements) lines.push('- ' + requirement);
  }
  if (estimate.phases.length) {
    lines.push('مراحل التنفيذ ومددها:');
    for (const phase of estimate.phases) {
      lines.push('- ' + phase.name + ': ' + phase.minDays + '–' + phase.maxDays + ' يوم (' + phase.basis + ')');
    }
  }
  if (estimate.costs.items.length) {
    lines.push('تفاصيل بنود التكلفة:');
    for (const item of estimate.costs.items) {
      lines.push('- ' + item.label + ' [' + item.category + ', ' + item.basis + ']: ' +
        item.quantity + ' ' + item.unit + ' × ' + money(item.unitCostUsd) +
        ' = ' + money(item.totalUsd));
      lines.push('  أساس التسعير: ' + item.evidence);
      if (item.confidence) lines.push('  مستوى الثقة: ' + item.confidence);
    }
  }
  if (estimate.unpricedItems.length) {
    lines.push('بنود بلا سعر:');
    for (const item of estimate.unpricedItems) lines.push('- ' + item);
  }
  if (estimate.assumptions.length) {
    lines.push('الافتراضات:');
    for (const item of estimate.assumptions) lines.push('- ' + item);
  }
  if (estimate.exclusions.length) {
    lines.push('ما لا يشمله التقدير:');
    for (const item of estimate.exclusions) lines.push('- ' + item);
  }
  if (estimate.unresolvedCriticalQuestions) {
    lines.push('أسئلة حرجة معلقة: ' + estimate.unresolvedCriticalQuestions);
  }
  return lines.join('\n');
}

module.exports = { createCustomerEstimate, createCustomerEstimateFromAnalysis, normalizeAiUsage, renderCustomerEstimate };
