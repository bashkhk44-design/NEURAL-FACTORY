'use strict';

const crypto = require('node:crypto');

function getPool() {
  return require('./db').pool;
}

function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ':' + stableJson(value[key])
    ).join(',') + '}';
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function isSecretReferenceKey(key) {
  const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  return /(?:ref|envname|binding)$/.test(normalized);
}

function isSecretMaterialKey(key) {
  const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  return ['password', 'secret', 'token', 'apikey', 'privatekey', 'credential']
    .some(fragment => normalized.includes(fragment));
}

function assertNoSecretMaterial(value, path = '$') {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSecretMaterial(item, path + '[' + index + ']'));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (!isSecretReferenceKey(key) && isSecretMaterialKey(key)) {
        throw new Error('Secret material is not allowed in capability configuration at ' + path + '.' + key);
      }
      assertNoSecretMaterial(child, path + '.' + key);
    }
    return;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^(?:sk-[A-Za-z0-9_-]{16,}|Bearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i.test(text) ||
        /^(?:postgres(?:ql)?:\/\/|mysql:\/\/)[^\s:@]+:[^\s@]+@/i.test(text)) {
      throw new Error('Secret-like value is not allowed in capability configuration at ' + path);
    }
  }
}

function validateSchemaValue(value, schema, path = '$') {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error('Capability config schema must be a JSON Schema object.');
  }
  const type = schema.type;
  const actual = Array.isArray(value) ? 'array'
    : value === null ? 'null'
      : Number.isInteger(value) ? 'integer'
        : typeof value;
  const compatible = !type ||
    (type === 'number' && actual === 'integer') ||
    (type === actual) ||
    (Array.isArray(type) && type.includes(actual));
  if (!compatible) throw new Error('Invalid configuration type at ' + path + ': expected ' + type + ', received ' + actual);

  if (Array.isArray(schema.enum) && !schema.enum.some(item => stableJson(item) === stableJson(value))) {
    throw new Error('Configuration value is not an allowed enum member at ' + path);
  }

  if (actual === 'object' && value !== null && !Array.isArray(value)) {
    const properties = schema.properties || {};
    for (const required of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(value, required)) {
        throw new Error('Missing required configuration field: ' + path + '.' + required);
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          throw new Error('Unknown configuration field: ' + path + '.' + key);
        }
      }
    }
    for (const [key, child] of Object.entries(value)) {
      if (properties[key]) validateSchemaValue(child, properties[key], path + '.' + key);
    }
  }
  if (actual === 'array' && schema.items) {
    value.forEach((item, index) => validateSchemaValue(item, schema.items, path + '[' + index + ']'));
  }
}

function validateCapabilityConfiguration(capability, configuration) {
  if (!capability || !capability.capability_key && !capability.capabilityKey) {
    throw new Error('Capability definition is required.');
  }
  if (!configuration || typeof configuration !== 'object' ||
      Array.isArray(configuration)) {
    throw new Error('Capability configuration must be a JSON object.');
  }
  assertNoSecretMaterial(configuration);
  const schema = capability.config_schema || capability.configSchema || { type: 'object' };
  validateSchemaValue(configuration, schema);
  const canonical = stableJson(configuration);
  return {
    configuration,
    configurationSha256: sha256(canonical)
  };
}

async function getProduct(productKey, version) {
  const result = await getPool().query(
    `SELECT product_key, version, display_name, description, status
     FROM product_catalog WHERE product_key = $1 AND version = $2`,
    [productKey, version]
  );
  return result.rows[0] || null;
}

async function getProductCapabilities(productKey, version) {
  const result = await getPool().query(
    `SELECT pc.product_key, pc.product_version, pc.capability_key,
            pc.capability_version, pc.required, pc.default_enabled,
            cd.display_name, cd.description, cd.config_schema,
            cd.acceptance_contract, cd.status
     FROM product_capabilities pc
     JOIN capability_definitions cd
       ON cd.capability_key = pc.capability_key
      AND cd.version = pc.capability_version
     WHERE pc.product_key = $1 AND pc.product_version = $2
     ORDER BY pc.capability_key, pc.capability_version`,
    [productKey, version]
  );
  return result.rows;
}

async function getCapability(capabilityKey, version) {
  const result = await getPool().query(
    `SELECT capability_key, version, display_name, description,
            config_schema, acceptance_contract, status
     FROM capability_definitions
     WHERE capability_key = $1 AND version = $2`,
    [capabilityKey, version]
  );
  return result.rows[0] || null;
}

function assertAcyclicDependencies(items, dependencyRows) {
  const selected = new Set(items.map(item =>
    String(item.capability_key || item.capabilityKey) + '@' +
    Number(item.capability_version || item.capabilityVersion)
  ));
  const graph = new Map();
  for (const row of dependencyRows) {
    const from = row.capability_key + '@' + Number(row.capability_version);
    const to = row.depends_on_key + '@' + Number(row.depends_on_version);
    if (!graph.has(from)) graph.set(from, []);
    graph.get(from).push(to);
  }
  const visiting = new Set();
  const visited = new Set();
  function visit(node) {
    if (visiting.has(node)) throw new Error('Capability dependency cycle detected: ' + node);
    if (visited.has(node)) return;
    visiting.add(node);
    for (const next of graph.get(node) || []) visit(next);
    visiting.delete(node);
    visited.add(node);
  }
  for (const node of selected) visit(node);
  return true;
}

async function validateCapabilityDependencies(items, client = getPool()) {
  if (!Array.isArray(items)) throw new Error('Capability items must be an array.');
  const keys = items.map(item => ({
    key: item.capability_key || item.capabilityKey,
    version: Number(item.capability_version || item.capabilityVersion)
  }));
  const rows = await client.query(
    `SELECT capability_key, capability_version, depends_on_key, depends_on_version
     FROM capability_dependencies`
  );
  assertAcyclicDependencies(items, rows.rows);
  const selected = new Set(keys.map(item => item.key + '@' + item.version));
  for (const item of keys) {
    const dependencies = rows.rows.filter(row =>
      row.capability_key === item.key && Number(row.capability_version) === item.version
    );
    for (const dependency of dependencies) {
      const target = dependency.depends_on_key + '@' + Number(dependency.depends_on_version);
      if (!selected.has(target)) {
        throw new Error('Missing required capability dependency: ' + target);
      }
    }
  }
  return true;
}

module.exports = {
  stableJson,
  sha256,
  assertNoSecretMaterial,
  validateCapabilityConfiguration,
  assertAcyclicDependencies,
  getProduct,
  getProductCapabilities,
  getCapability,
  validateCapabilityDependencies
};
