'use strict';

const KEY = /^[a-z][a-z0-9_]{1,63}$/;
const ACTION = /^[a-z][a-z0-9_]{1,63}$/;

function validateActionList(value, name, { allowEmpty = false } = {}) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) ||
      value.some(item => typeof item !== 'string' || !ACTION.test(item))) {
    throw new TypeError(name + ' must be ' +
      (allowEmpty ? 'an array' : 'a non-empty array') +
      ' of stable action keys.');
  }
  if (new Set(value).size !== value.length) {
    throw new TypeError(name + ' must not contain duplicate action keys.');
  }
  return Object.freeze([...value]);
}

function defineProductEngine(definition) {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    throw new TypeError('Product engine definition must be an object.');
  }

  const {
    productKey,
    displayName,
    customerFlows,
    customerActions,
    privilegedActions = [],
    internalActions = [],
    requiredIntegrations,
    safetyRules,
    actionDescriptions,
    acceptanceEvidence = []
  } = definition;

  if (!KEY.test(productKey || '')) throw new TypeError('Invalid product key.');
  if (typeof displayName !== 'string' || !displayName.trim()) {
    throw new TypeError('Product display name is required.');
  }

  for (const [name, value] of Object.entries({
    customerFlows, requiredIntegrations, safetyRules
  })) {
    if (!Array.isArray(value) || value.length === 0 ||
        value.some(item => typeof item !== 'string' || !item.trim())) {
      throw new TypeError(name + ' must be a non-empty string array.');
    }
  }

  if (new Set(customerFlows).size !== customerFlows.length ||
      customerFlows.some(item => !ACTION.test(item))) {
    throw new TypeError('Customer flow actions must be unique stable keys.');
  }

  const cleanCustomerActions = validateActionList(customerActions, 'customerActions');
  const cleanPrivilegedActions = validateActionList(privilegedActions, 'privilegedActions', { allowEmpty: true });
  const cleanInternalActions = validateActionList(internalActions, 'internalActions', { allowEmpty: true });
  const allActions = [
    ...cleanCustomerActions,
    ...cleanPrivilegedActions,
    ...cleanInternalActions
  ];
  if (new Set(allActions).size !== allActions.length) {
    throw new TypeError('Customer, privileged, and internal actions must be disjoint.');
  }

  if (!actionDescriptions || typeof actionDescriptions !== 'object' || Array.isArray(actionDescriptions)) {
    throw new TypeError('actionDescriptions must describe every declared action.');
  }
  const actionKeys = Object.keys(actionDescriptions).sort();
  const expectedActionKeys = [...allActions].sort();
  if (actionKeys.length !== expectedActionKeys.length || actionKeys.some((key, index) => key !== expectedActionKeys[index])) {
    throw new TypeError('actionDescriptions must match all declared actions exactly.');
  }
  const cleanActionDescriptions = {};
  for (const [action, description] of Object.entries(actionDescriptions)) {
    if (!ACTION.test(action) || typeof description !== 'string' || !description.trim() || description.trim().length > 500) {
      throw new TypeError('Each action description must be a non-empty string of at most 500 characters.');
    }
    cleanActionDescriptions[action] = description.trim();
  }

  if (!['contract_only', 'implemented'].includes(definition.implementationStatus)) {
    throw new TypeError('Engine implementation status must be contract_only or implemented.');
  }
  if (!Array.isArray(acceptanceEvidence) ||
      acceptanceEvidence.some(item => typeof item !== 'string' || !/^[a-z0-9][a-z0-9._:-]{2,127}$/.test(item)) ||
      new Set(acceptanceEvidence).size !== acceptanceEvidence.length) {
    throw new TypeError('Engine acceptance evidence must be a unique list of stable test identifiers.');
  }
  if (definition.implementationStatus === 'implemented' && acceptanceEvidence.length === 0) {
    throw new TypeError('An implemented engine requires explicit runtime acceptance test evidence.');
  }
  if (definition.implementationStatus === 'contract_only' && acceptanceEvidence.length > 0) {
    throw new TypeError('Contract-only engines cannot claim runtime acceptance evidence.');
  }

  return Object.freeze({
    productKey,
    displayName,
    implementationStatus: definition.implementationStatus,
    acceptanceEvidence: Object.freeze([...acceptanceEvidence]),
    customerFlows: Object.freeze([...customerFlows]),
    customerActions: cleanCustomerActions,
    privilegedActions: cleanPrivilegedActions,
    internalActions: cleanInternalActions,
    actionDescriptions: Object.freeze(cleanActionDescriptions),
    requiredIntegrations: Object.freeze([...requiredIntegrations]),
    safetyRules: Object.freeze([...safetyRules])
  });
}

module.exports = { defineProductEngine };
