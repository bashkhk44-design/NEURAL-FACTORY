'use strict';

const registry = require('./capability-registry');

function getPool() {
  return require('./db').pool;
}

async function createCapabilityProfile({
  projectId,
  specVersion,
  productKey,
  productVersion
}) {
  if (!Number.isInteger(Number(projectId)) || Number(projectId) < 1 ||
      !Number.isInteger(Number(specVersion)) || Number(specVersion) < 1 ||
      !productKey || !Number.isInteger(Number(productVersion)) || Number(productVersion) < 1) {
    throw new Error('Capability profile identifiers are invalid.');
  }

  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const spec = await client.query(
      `SELECT project_id, version, status FROM project_specs
       WHERE project_id = $1 AND version = $2 FOR UPDATE`,
      [projectId, specVersion]
    );
    if (!spec.rowCount || spec.rows[0].status !== 'approved') {
      throw new Error('An approved project specification is required.');
    }

    const product = await client.query(
      `SELECT product_key, version, status
       FROM product_catalog
       WHERE product_key = $1 AND version = $2
       FOR SHARE`,
      [productKey, productVersion]
    );
    if (!product.rowCount || product.rows[0].status !== 'active') {
      throw new Error('The requested product version is unavailable.');
    }

    const next = await client.query(
      `SELECT COALESCE(MAX(profile_version), 0) + 1 AS next_version
       FROM project_capability_profiles
       WHERE project_id = $1 AND spec_version = $2`,
      [projectId, specVersion]
    );
    const inserted = await client.query(
      `INSERT INTO project_capability_profiles
       (project_id, spec_version, profile_version, product_key, product_version)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [projectId, specVersion, Number(next.rows[0].next_version), productKey, productVersion]
    );
    await client.query('COMMIT');
    return inserted.rows[0];
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    client.release();
  }
}

async function addCapability({
  profileId,
  capabilityKey,
  capabilityVersion,
  configuration = {},
  enabled = true
}) {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const profileResult = await client.query(
      `SELECT id, product_key, product_version, status
       FROM project_capability_profiles WHERE id = $1 FOR UPDATE`,
      [profileId]
    );
    if (!profileResult.rowCount || profileResult.rows[0].status !== 'draft') {
      throw new Error('Only an existing draft capability profile can be changed.');
    }
    const profile = profileResult.rows[0];

    const allowed = await client.query(
      `SELECT pc.capability_key, pc.capability_version, cd.config_schema
       FROM product_capabilities pc
       JOIN capability_definitions cd
         ON cd.capability_key = pc.capability_key
        AND cd.version = pc.capability_version
       WHERE pc.product_key = $1 AND pc.product_version = $2
         AND pc.capability_key = $3 AND pc.capability_version = $4
         AND cd.status = 'active'
       FOR SHARE OF pc, cd`,
      [profile.product_key, profile.product_version, capabilityKey, capabilityVersion]
    );
    if (!allowed.rowCount) {
      throw new Error('Capability version is not registered for this product version.');
    }

    const validated = registry.validateCapabilityConfiguration(
      { capability_key: capabilityKey, config_schema: allowed.rows[0].config_schema },
      configuration
    );
    const inserted = await client.query(
      `INSERT INTO project_capability_items
       (profile_id, product_key, product_version, capability_key,
        capability_version, configuration, configuration_sha256, enabled)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)
       ON CONFLICT (profile_id, capability_key) DO UPDATE SET
         capability_version = EXCLUDED.capability_version,
         configuration = EXCLUDED.configuration,
         configuration_sha256 = EXCLUDED.configuration_sha256,
         enabled = EXCLUDED.enabled
       RETURNING *`,
      [profileId, profile.product_key, profile.product_version, capabilityKey,
       capabilityVersion, JSON.stringify(configuration), validated.configurationSha256, enabled === true]
    );
    await client.query('COMMIT');
    return inserted.rows[0];
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    client.release();
  }
}

async function loadProfileForValidation(profileId, client) {
  const profileResult = await client.query(
    `SELECT p.*, s.status AS spec_status, pc.status AS product_status
     FROM project_capability_profiles p
     JOIN project_specs s
       ON s.project_id = p.project_id AND s.version = p.spec_version
     JOIN product_catalog pc
       ON pc.product_key = p.product_key AND pc.version = p.product_version
     WHERE p.id = $1
     FOR SHARE OF s, pc`,
    [profileId]
  );
  if (!profileResult.rowCount) throw new Error('Capability profile not found.');
  const profile = profileResult.rows[0];
  const itemsResult = await client.query(
    `SELECT i.capability_key, i.capability_version, i.configuration,
            i.configuration_sha256, i.enabled, cd.config_schema,
            cd.acceptance_contract, cd.status AS capability_status, pc.required
     FROM project_capability_items i
     JOIN capability_definitions cd
       ON cd.capability_key = i.capability_key
      AND cd.version = i.capability_version
     JOIN product_capabilities pc
       ON pc.product_key = i.product_key
      AND pc.product_version = i.product_version
      AND pc.capability_key = i.capability_key
      AND pc.capability_version = i.capability_version
     WHERE i.profile_id = $1
     ORDER BY i.capability_key, i.capability_version
     FOR SHARE OF cd, pc`,
    [profileId]
  );
  return { profile, items: itemsResult.rows };
}

async function validateCapabilityProfile(profileId, client = getPool()) {
  const { profile, items } = await loadProfileForValidation(profileId, client);
  if (profile.spec_status !== 'approved') {
    throw new Error('Capability profile specification is no longer approved.');
  }
  if (profile.product_status !== 'active') {
    throw new Error('Capability profile product version is no longer active.');
  }
  const enabledItems = items.filter(item => item.enabled);
  const selected = new Set(enabledItems.map(item => item.capability_key + '@' + Number(item.capability_version)));

  for (const item of items) {
    if (item.enabled && item.capability_status !== 'active') {
      throw new Error('Enabled capability version is no longer active: ' + item.capability_key);
    }
    const verified = registry.validateCapabilityConfiguration(item, item.configuration);
    if (verified.configurationSha256 !== item.configuration_sha256) {
      throw new Error('Capability configuration integrity check failed: ' + item.capability_key);
    }
    if (item.required && !item.enabled) {
      throw new Error('Required capability is disabled: ' + item.capability_key);
    }
  }

  const required = await client.query(
    `SELECT capability_key, capability_version
     FROM product_capabilities
     WHERE product_key = $1 AND product_version = $2 AND required = TRUE
     FOR SHARE`,
    [profile.product_key, profile.product_version]
  );
  for (const item of required.rows) {
    if (!selected.has(item.capability_key + '@' + Number(item.capability_version))) {
      throw new Error('Required capability is missing: ' + item.capability_key);
    }
  }

  await registry.validateCapabilityDependencies(enabledItems, client);
  const snapshot = {
    schemaVersion: 1,
    projectId: String(profile.project_id),
    specVersion: Number(profile.spec_version),
    profileVersion: Number(profile.profile_version),
    product: {
      key: profile.product_key,
      version: Number(profile.product_version)
    },
    capabilities: enabledItems.map(item => ({
      key: item.capability_key,
      version: Number(item.capability_version),
      configuration: item.configuration,
      configurationSha256: item.configuration_sha256,
      acceptanceContract: item.acceptance_contract
    }))
  };
  snapshot.capabilities.sort((a, b) =>
    a.key.localeCompare(b.key) || a.version - b.version
  );
  const canonical = registry.stableJson(snapshot);
  return {
    profile,
    items,
    snapshot,
    snapshotSha256: registry.sha256(canonical)
  };
}

async function approveCapabilityProfile(profileId, approver) {
  if (!approver || typeof approver !== 'string') {
    throw new Error('An approval actor identifier is required.');
  }
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query(
      'SELECT id, status FROM project_capability_profiles WHERE id = $1 FOR UPDATE',
      [profileId]
    );
    if (!current.rowCount || current.rows[0].status !== 'draft') {
      throw new Error('Only a draft capability profile can be approved.');
    }
    const validated = await validateCapabilityProfile(profileId, client);
    const updated = await client.query(
      `UPDATE project_capability_profiles
       SET status = 'approved', snapshot = $2::jsonb,
           snapshot_sha256 = $3, approved_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND status = 'draft'
       RETURNING *`,
      [profileId, JSON.stringify(validated.snapshot), validated.snapshotSha256]
    );
    await client.query(
      `INSERT INTO project_events(project_id, event_type, details)
       VALUES ($1, 'capability_profile_approved', $2::jsonb)`,
      [validated.profile.project_id, JSON.stringify({
        profileId: String(profileId),
        specVersion: Number(validated.profile.spec_version),
        profileVersion: Number(validated.profile.profile_version),
        approvedBy: approver,
        snapshotSha256: validated.snapshotSha256
      })]
    );
    await client.query('COMMIT');
    return updated.rows[0];
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    client.release();
  }
}

async function getApprovedCapabilityProfile(projectId, specVersion) {
  const result = await getPool().query(
    `SELECT * FROM project_capability_profiles
     WHERE project_id = $1 AND spec_version = $2 AND status = 'approved'
     ORDER BY profile_version DESC LIMIT 1`,
    [projectId, specVersion]
  );
  if (!result.rowCount) return null;
  const profile = result.rows[0];
  const canonical = registry.stableJson(profile.snapshot);
  if (registry.sha256(canonical) !== profile.snapshot_sha256) {
    throw new Error('Approved capability snapshot integrity check failed.');
  }
  return profile;
}

async function rejectCapabilityProfile(profileId, reason) {
  const rejectionReason = String(reason || '').slice(0, 1000);
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query(
      `SELECT id, project_id, spec_version, profile_version
       FROM project_capability_profiles
       WHERE id = $1 AND status = 'draft'
       FOR UPDATE`,
      [profileId]
    );
    if (!current.rowCount) {
      throw new Error('Only a draft capability profile can be rejected.');
    }
    const updated = await client.query(
      `UPDATE project_capability_profiles
       SET status = 'rejected', rejection_reason = $2, updated_at = NOW()
       WHERE id = $1 AND status = 'draft'
       RETURNING *`,
      [profileId, rejectionReason]
    );
    await client.query(
      `INSERT INTO project_events(project_id, event_type, details)
       VALUES ($1, 'capability_profile_rejected', $2::jsonb)`,
      [current.rows[0].project_id, JSON.stringify({
        profileId: String(profileId),
        specVersion: Number(current.rows[0].spec_version),
        profileVersion: Number(current.rows[0].profile_version),
        reason: rejectionReason
      })]
    );
    await client.query('COMMIT');
    return { ...updated.rows[0], rejectionReason };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  createCapabilityProfile,
  addCapability,
  validateCapabilityProfile,
  approveCapabilityProfile,
  getApprovedCapabilityProfile,
  rejectCapabilityProfile
};
