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
    safetyRules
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

  if (definition.implementationStatus !== 'contract_only') {
    throw new TypeError('Engines remain contract_only until runtime acceptance tests pass.');
  }

  return Object.freeze({
    productKey,
    displayName,
    implementationStatus: 'contract_only',
    customerFlows: Object.freeze([...customerFlows]),
    customerActions: cleanCustomerActions,
    privilegedActions: cleanPrivilegedActions,
    internalActions: cleanInternalActions,
    requiredIntegrations: Object.freeze([...requiredIntegrations]),
    safetyRules: Object.freeze([...safetyRules])
  });
}

module.exports = { defineProductEngine };
