'use strict';

const CURRENCIES = new Set(['USD', 'EUR', 'TRY', 'SYP', 'SAR', 'AED', 'GBP']);
const CERTAINTY = new Set(['confirmed', 'estimated']);

function fail(message) {
  throw new TypeError('Customer project estimate: ' + message);
}

function finiteRange(value, label, { integer = false } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(label + ' must be a { min, max } range.');
  const min = Number(value.min);
  const max = Number(value.max);
  if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max < min ||
      (integer && (!Number.isSafeInteger(min) || !Number.isSafeInteger(max)))) {
    fail(label + ' range is invalid.');
  }
  return { min, max };
}

function forecastRange(value, label, options = {}) {
  const range = finiteRange(value, label, options);
  const certainty = value.certainty || 'estimated';
  if (!CERTAINTY.has(certainty)) fail(label + ' certainty must be confirmed or estimated.');
  return { ...range, certainty };
}

function combinedSource(source, ...forecasts) {
  return {
    ...source,
    certainty: source.certainty === 'confirmed' && forecasts.every(item => item.certainty === 'confirmed')
      ? 'confirmed' : 'estimated'
  };
}

function normalizeSource(item, currency, label) {
  const certainty = item.certainty;
  if (!CERTAINTY.has(certainty)) fail(label + ' certainty must be confirmed or estimated.');
  if (item.currency !== currency) fail(label + ' currency must match the estimate currency.');
  if (typeof item.source !== 'string' || !item.source.trim() || item.source.length > 300) {
    fail(label + ' requires a traceable source.');
  }
  const verifiedAt = item.verifiedAt == null ? null : String(item.verifiedAt);
  if (certainty === 'confirmed' && (!verifiedAt || !Number.isFinite(Date.parse(verifiedAt)))) {
    fail(label + ' confirmed values require a valid verifiedAt timestamp.');
  }
  return { certainty, source: item.source.trim(), verifiedAt };
}

function normalizePayer(value, label) {
  if (!['factory', 'customer', 'shared'].includes(value)) {
    fail(label + ' payer must be factory, customer, or shared.');
  }
  return value;
}

function registerUniqueKey(seen, value, label) {
    const normalized = value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-US');
  if (seen.has(normalized)) fail('duplicate ' + label + ' entry: ' + value.trim() + '.');
  seen.add(normalized);
}

function round(value) {
  return Number(value.toFixed(8));
}

function addRange(target, range) {
  target.min += range.min;
  target.max += range.max;
}

function computeCriticalPath(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) return null;
  const byId = new Map();
  for (const task of tasks) {
    if (!task || typeof task !== 'object' || typeof task.id !== 'string' ||
        !/^[A-Za-z0-9._-]{1,80}$/.test(task.id) || byId.has(task.id)) {
      fail('workPlan task IDs must be unique safe strings.');
    }
    const durationDays = finiteRange(task.durationDays, 'task ' + task.id + ' durationDays');
    const dependsOn = task.dependsOn == null ? [] : task.dependsOn;
    if (!Array.isArray(dependsOn) || dependsOn.some(id => typeof id !== 'string' || id === task.id) ||
        new Set(dependsOn).size !== dependsOn.length) {
      fail('task ' + task.id + ' dependencies are invalid.');
    }
    byId.set(task.id, { id: task.id, durationDays, dependsOn: [...dependsOn] });
  }

  const visiting = new Set();
  const visited = new Set();
  const totals = new Map();
  function visit(id) {
    if (visiting.has(id)) fail('workPlan contains a dependency cycle.');
    if (visited.has(id)) return totals.get(id);
    const task = byId.get(id);
    if (!task) fail('workPlan dependency references an unknown task.');
    visiting.add(id);
    let minBefore = 0;
    let maxBefore = 0;
    for (const dependency of task.dependsOn) {
      if (!byId.has(dependency)) fail('workPlan dependency references an unknown task.');
      const prior = visit(dependency);
      minBefore = Math.max(minBefore, prior.min);
      maxBefore = Math.max(maxBefore, prior.max);
    }
    visiting.delete(id);
    visited.add(id);
    const total = {
      min: minBefore + task.durationDays.min,
      max: maxBefore + task.durationDays.max
    };
    totals.set(id, total);
    return total;
  }
  for (const id of byId.keys()) visit(id);
  let min = 0;
  let max = 0;
  for (const value of totals.values()) {
    min = Math.max(min, value.min);
    max = Math.max(max, value.max);
  }
  return { min: round(min), max: round(max), unit: 'days', method: 'critical_path' };
}

function createCustomerProjectEstimate(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('input must be an object.');
  const currency = input.currency || 'USD';
  if (!CURRENCIES.has(currency)) fail('currency is not supported.');
  const requirements = input.requirements || {};
  const confirmedRequirements = Array.isArray(requirements.confirmed) ? requirements.confirmed : [];
  const missingRequirements = Array.isArray(requirements.missing) ? requirements.missing : [];
  const unsupportedFeatures = Array.isArray(requirements.unsupported) ? requirements.unsupported : [];
  if ([confirmedRequirements, missingRequirements, unsupportedFeatures].some(list =>
    list.some(value => typeof value !== 'string' || !value.trim() || value.length > 1200))) {
    fail('requirements lists must contain non-empty strings.');
  }

  const workPlan = Array.isArray(input.workPlan) ? input.workPlan : [];
  const duration = computeCriticalPath(workPlan);
  const confirmed = { min: 0, max: 0 };
  const estimated = { min: 0, max: 0 };
  const pricedItems = [];
  const missingCostItems = [];
  const payerTotals = {
    factory: { min: 0, max: 0 },
    customer: { min: 0, max: 0 },
    shared: { min: 0, max: 0 }
  };
  const expectedCostItems = input.expectedCostItems;
  if (!Array.isArray(expectedCostItems) || expectedCostItems.length === 0 ||
      expectedCostItems.some(key => typeof key !== 'string' || key.trim() !== key ||
        !/^(labor|ai|infrastructure):.{1,200}$/u.test(key) || /[\u0000-\u001F\u007F]/u.test(key)) ||
      new Set(expectedCostItems).size !== expectedCostItems.length) {
    fail('expectedCostItems must enumerate every expected cost item.');
  }

  function addPricedItem(key, category, label, range, source, payer) {
    addRange(source.certainty === 'confirmed' ? confirmed : estimated, range);
    addRange(payerTotals[payer], range);
    pricedItems.push({
      key, category, label, payer, currency,
      amount: { min: round(range.min), max: round(range.max) },
      certainty: source.certainty, source: source.source, verifiedAt: source.verifiedAt
    });
  }

  const labor = Array.isArray(input.labor) ? input.labor : [];
  const laborKeys = new Set();
  for (const item of labor) {
    if (!item || typeof item.role !== 'string' || !item.role.trim()) fail('labor entries require a role.');
    registerUniqueKey(laborKeys, item.role, 'labor role');
    const hours = forecastRange(item.hours, 'labor hours');
    const payer = normalizePayer(item.payer, 'labor');
    if (!item.hourlyRate) {
      missingCostItems.push('labor:' + item.role.trim());
      continue;
    }
    const rate = finiteRange(item.hourlyRate.amountPerHour, 'labor hourly rate');
    const source = normalizeSource(item.hourlyRate, currency, 'labor hourly rate');
    addPricedItem('labor:' + item.role.trim(), 'labor', item.role.trim(), {
      min: hours.min * rate.min, max: hours.max * rate.max
    }, combinedSource(source, hours), payer);
  }

  const aiUsage = Array.isArray(input.aiUsage) ? input.aiUsage : [];
  const aiKeys = new Set();
  for (const item of aiUsage) {
    if (!item || typeof item.provider !== 'string' || !item.provider.trim() ||
        typeof item.model !== 'string' || !item.model.trim() ||
        typeof item.stage !== 'string' || !item.stage.trim()) {
      fail('AI usage entries require provider, model, and stage.');
    }
    registerUniqueKey(aiKeys, [item.provider, item.model, item.stage].join(':'), 'AI provider/model/stage');
    if (item.payer !== undefined && item.payer !== 'factory') {
      fail('AI provider costs are factory-paid and cannot be assigned to the customer.');
    }
    if (!item.pricing) {
      missingCostItems.push('ai:' + item.provider + ':' + item.model + ':' + item.stage);
      continue;
    }
    const inputTokens = forecastRange(item.inputTokens, 'AI inputTokens', { integer: true });
    const outputTokens = forecastRange(item.outputTokens, 'AI outputTokens', { integer: true });
    const inputRate = finiteRange(item.pricing.inputPerMillion, 'AI input price');
    const outputRate = finiteRange(item.pricing.outputPerMillion, 'AI output price');
    const source = normalizeSource(item.pricing, currency, 'AI pricing');
    addPricedItem('ai:' + item.provider + ':' + item.model + ':' + item.stage, 'ai', item.provider + ':' + item.model + ':' + item.stage, {
      min: (inputTokens.min * inputRate.min + outputTokens.min * outputRate.min) / 1000000,
      max: (inputTokens.max * inputRate.max + outputTokens.max * outputRate.max) / 1000000
    }, combinedSource(source, inputTokens, outputTokens), 'factory');
  }

  const infrastructure = Array.isArray(input.infrastructure) ? input.infrastructure : [];
  const infrastructureKeys = new Set();
  for (const item of infrastructure) {
    if (!item || typeof item.service !== 'string' || !item.service.trim()) {
      fail('infrastructure entries require a service name.');
    }
    registerUniqueKey(infrastructureKeys, item.service, 'infrastructure service');
    const quantity = forecastRange(item.quantity, 'infrastructure quantity');
    const payer = normalizePayer(item.payer, 'infrastructure');
    const periods = forecastRange(item.periods || { min: 1, max: 1, certainty: 'confirmed' }, 'infrastructure periods');
    if (!item.unitPrice) {
      missingCostItems.push('infrastructure:' + item.service.trim());
      continue;
    }
    const unitPrice = finiteRange(item.unitPrice.amount, 'infrastructure unit price');
    const source = normalizeSource(item.unitPrice, currency, 'infrastructure price');
    addPricedItem('infrastructure:' + item.service.trim(), 'infrastructure', item.service.trim(), {
      min: quantity.min * periods.min * unitPrice.min,
      max: quantity.max * periods.max * unitPrice.max
    }, combinedSource(source, quantity, periods), payer);
  }

  const knownCostItems = new Set([...pricedItems.map(item => item.key), ...missingCostItems]);
  for (const key of expectedCostItems) {
    if (!knownCostItems.has(key)) missingCostItems.push('unaccounted:' + key);
  }

  const contingency = input.contingency || { percent: 0, rationale: 'No contingency configured.' };
  const contingencyPercent = Number(contingency.percent);
  if (!Number.isFinite(contingencyPercent) || contingencyPercent < 0 || contingencyPercent > 100) {
    fail('contingency percent must be between 0 and 100.');
  }
  if (contingencyPercent > 0 && (typeof contingency.rationale !== 'string' || !contingency.rationale.trim())) {
    fail('a contingency rationale is required when contingency is non-zero.');
  }
  const subtotalMin = confirmed.min + estimated.min;
  const subtotalMax = confirmed.max + estimated.max;
  const contingencyRange = {
    min: subtotalMin * contingencyPercent / 100,
    max: subtotalMax * contingencyPercent / 100
  };
  estimated.min += contingencyRange.min;
  estimated.max += contingencyRange.max;
  // The factory carries the contingency buffer; provider usage is always factory-paid.
  addRange(payerTotals.factory, contingencyRange);

  const risks = Array.isArray(input.risks) ? input.risks : [];
  const assumptions = Array.isArray(input.assumptions) ? input.assumptions : [];
  for (const list of [risks, assumptions]) {
    if (list.some(value => typeof value !== 'string' || !value.trim() || value.length > 1200)) {
      fail('risks and assumptions must contain non-empty strings.');
    }
  }
  const ready = Boolean(duration) && missingRequirements.length === 0 &&
    missingCostItems.length === 0 && pricedItems.length > 0;

  return Object.freeze({
    schemaVersion: 1,
    status: ready ? 'ready_for_customer_review' : 'needs_inputs',
    customerApprovalAllowed: ready,
    currency,
    scope: Object.freeze({
      confirmedRequirements: Object.freeze([...confirmedRequirements]),
      missingRequirements: Object.freeze([...missingRequirements]),
      unsupportedFeatures: Object.freeze([...unsupportedFeatures])
    }),
    workPlan: Object.freeze(workPlan.map(task => Object.freeze({
      id: task.id, title: String(task.title || task.id),
      dependsOn: Object.freeze([...(task.dependsOn || [])]),
      durationDays: Object.freeze({ ...task.durationDays })
    }))),
    duration,
    resources: Object.freeze({
      labor: Object.freeze(labor.map(item => Object.freeze({
        role: item.role, payer: item.payer, hours: Object.freeze({ ...item.hours })
      }))),
      aiProviders: Object.freeze(aiUsage.map(item => Object.freeze({
        provider: item.provider, model: item.model, stage: item.stage, payer: 'factory',
        inputTokens: Object.freeze({ ...item.inputTokens }),
        outputTokens: Object.freeze({ ...item.outputTokens })
      }))),
      infrastructure: Object.freeze(infrastructure.map(item => Object.freeze({
        service: item.service, payer: item.payer, quantity: Object.freeze({ ...item.quantity }),
        periods: Object.freeze({ ...(item.periods || { min: 1, max: 1 }) })
      })))
    }),
    costs: Object.freeze({
      confirmed: Object.freeze({ min: round(confirmed.min), max: round(confirmed.max) }),
      estimated: Object.freeze({ min: round(estimated.min), max: round(estimated.max) }),
      contingency: Object.freeze({
        percent: contingencyPercent,
        amount: Object.freeze({ min: round(contingencyRange.min), max: round(contingencyRange.max) }),
        rationale: String(contingency.rationale || '')
      }),
      total: Object.freeze({
        min: round(confirmed.min + estimated.min),
        max: round(confirmed.max + estimated.max),
        currency
      }),
      byPayer: Object.freeze(Object.fromEntries(Object.entries(payerTotals).map(([payer, range]) =>
        [payer, Object.freeze({ min: round(range.min), max: round(range.max), currency })]))),
      expectedCostItems: Object.freeze([...expectedCostItems]),
      pricedItems: Object.freeze(pricedItems),
      missingCostItems: Object.freeze(missingCostItems)
    }),
    risks: Object.freeze([...risks]),
    assumptions: Object.freeze([...assumptions]),
    approval: Object.freeze({
      required: true, state: ready ? 'awaiting_customer_approval' : 'needs_inputs',
      executionAllowed: false
    })
  });
}


function createCustomerProjectEstimateFromAnalysis({ analysis, estimateInputs = {} } = {}) {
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
  const confirmed = Array.isArray(structured.confirmedRequirements)
    ? structured.confirmedRequirements.map(item => item && item.statement)
      .filter(value => typeof value === 'string' && value.trim())
    : [];
  const questions = Array.isArray(structured.blockingQuestions)
    ? structured.blockingQuestions
    : (Array.isArray(structured.openQuestions) ? structured.openQuestions : []);
  const blockingRequirements = questions
    .filter(item => item && ['critical', 'high'].includes(String(item.priority || '').toLowerCase()))
    .map(item => String(item.question || item.statement || 'Unresolved critical project requirement').trim())
    .filter(Boolean);
  const suppliedRequirements = estimateInputs.requirements || {};
  const missing = [
    ...(Array.isArray(suppliedRequirements.missing) ? suppliedRequirements.missing : []),
    ...blockingRequirements
  ];
  if (!confirmed.length) missing.push('No confirmed project requirements were provided by the analysis.');
  return createCustomerProjectEstimate({
    ...estimateInputs,
    requirements: {
      ...suppliedRequirements,
      confirmed,
      missing,
      unsupported: Array.isArray(suppliedRequirements.unsupported) ? suppliedRequirements.unsupported : []
    }
  });
}

function renderCustomerProjectEstimate(estimate) {
  if (!estimate || estimate.schemaVersion !== 1 || !estimate.costs || !estimate.costs.byPayer) {
    throw new TypeError('A version 1 customer project estimate is required.');
  }
  const money = range => Number(range.min).toFixed(2) + '–' + Number(range.max).toFixed(2) + ' ' + estimate.currency;
  const lines = [
    'تقدير المشروع (ليس فاتورة):',
    'الحالة: ' + estimate.status,
    'العملة: ' + estimate.currency,
    'المدة الحرجة: ' + (estimate.duration
      ? Number(estimate.duration.min).toFixed(2) + '–' + Number(estimate.duration.max).toFixed(2) + ' يوم'
      : 'غير متاحة'),
    'الإجمالي: ' + money(estimate.costs.total),
    'حصة المصنع: ' + money(estimate.costs.byPayer.factory),
    'حصة العميل: ' + money(estimate.costs.byPayer.customer),
    'التكاليف المشتركة: ' + money(estimate.costs.byPayer.shared),
    'السماح بموافقة العميل: ' + (estimate.customerApprovalAllowed ? 'نعم' : 'لا، توجد مدخلات ناقصة'),
    'تفويض التنفيذ: غير مسموح قبل موافقة العميل وتفويضه المستقل'
  ];
  if (estimate.scope.confirmedRequirements.length) {
    lines.push('المتطلبات المؤكدة:');
    for (const item of estimate.scope.confirmedRequirements) lines.push('- ' + item);
  }
  if (estimate.scope.missingRequirements.length) {
    lines.push('متطلبات ناقصة:');
    for (const item of estimate.scope.missingRequirements) lines.push('- ' + item);
  }
  if (estimate.scope.unsupportedFeatures.length) {
    lines.push('ميزات غير مدعومة حالياً:');
    for (const item of estimate.scope.unsupportedFeatures) lines.push('- ' + item);
  }
  if (estimate.costs.pricedItems.length) {
    lines.push('تفاصيل التكاليف:');
    for (const item of estimate.costs.pricedItems) {
      lines.push('- ' + item.label + ' [' + item.category + '] — ' + item.payer + ': ' + money(item.amount) +
        ' (' + item.certainty + '; ' + item.source + ')');
    }
  }
  if (estimate.costs.missingCostItems.length) {
    lines.push('بنود تحتاج تسعيراً:');
    for (const item of estimate.costs.missingCostItems) lines.push('- ' + item);
  }
  if (estimate.risks.length) {
    lines.push('المخاطر:');
    for (const item of estimate.risks) lines.push('- ' + item);
  }
  if (estimate.assumptions.length) {
    lines.push('الافتراضات:');
    for (const item of estimate.assumptions) lines.push('- ' + item);
  }
  return lines.join('\\n');
}

module.exports = {
  createCustomerProjectEstimate,
  createCustomerProjectEstimateFromAnalysis,
  computeCriticalPath,
  renderCustomerProjectEstimate
};
