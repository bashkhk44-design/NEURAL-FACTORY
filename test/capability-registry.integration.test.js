'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('capability registry lifecycle is enforced on disposable PostgreSQL', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const capabilities = require('../project-capabilities');
  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const telegramUserId = String(700000000000 + Math.floor(Math.random() * 90000000000));
  let projectId;
  let clientId;
  let approvedProfileId;
  let rejectedProfileId;

  try {
    pool.options.ssl = false;

    const seededBrowse = await pool.query(
      `SELECT pc.required, cd.status, cd.config_schema, cd.acceptance_contract
       FROM product_capabilities pc
       JOIN capability_definitions cd
         ON cd.capability_key = pc.capability_key
        AND cd.version = pc.capability_version
       WHERE pc.product_key = 'store' AND pc.product_version = 1
         AND pc.capability_key = 'browse_products' AND pc.capability_version = 1`
    );
    assert.equal(seededBrowse.rowCount, 1);
    assert.equal(seededBrowse.rows[0].required, false);
    assert.equal(seededBrowse.rows[0].status, 'active');
    assert.equal(seededBrowse.rows[0].acceptance_contract.readOnly, true);

    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [telegramUserId, 'Capability registry integration']
    );
    clientId = client.rows[0].id;

    const project = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'store', 'spec_approved') RETURNING id`,
      [clientId, 'Capability registry integration ' + suffix]
    );
    projectId = project.rows[0].id;

    await pool.query(
      `INSERT INTO project_specs (project_id, version, spec, status, approved_at)
       VALUES ($1, 1, $2::jsonb, 'approved', NOW())`,
      [projectId, JSON.stringify({ purpose: 'integration fixture' })]
    );

    // Use a fresh product version so this lifecycle test is isolated from other
    // integration tests that approve profiles for store v1 in the shared CI DB.
    const productVersion = 2;
    await pool.query(
      `INSERT INTO product_catalog (product_key, version, display_name, description)
       VALUES ('store', $1, 'Store CI lifecycle version', 'Isolated registry lifecycle fixture')`,
      [productVersion]
    );

    const catalogKey = 'ci_catalog_' + suffix;
    const checkoutKey = 'ci_checkout_' + suffix;
    await pool.query(
      `INSERT INTO capability_definitions
       (capability_key, version, display_name, config_schema, acceptance_contract)
       VALUES
       ($1, 1, 'CI catalog capability',
        '{"type":"object","properties":{"category":{"type":"string"}},"required":["category"],"additionalProperties":false}'::jsonb,
        '{"checks":["catalog fixture"]}'::jsonb),
       ($2, 1, 'CI checkout capability',
        '{"type":"object","properties":{"currency":{"type":"string","enum":["USD","EUR"]}},"required":["currency"],"additionalProperties":false}'::jsonb,
        '{"checks":["checkout fixture"]}'::jsonb)`,
      [catalogKey, checkoutKey]
    );
    await pool.query(
      `INSERT INTO product_capabilities
       (product_key, product_version, capability_key, capability_version, required)
       VALUES ('store', $3, $1, 1, FALSE), ('store', $3, $2, 1, TRUE),
              ('store', $3, 'browse_products', 1, FALSE)`,
      [catalogKey, checkoutKey, productVersion]
    );
    await pool.query(
      `INSERT INTO capability_dependencies
       (capability_key, capability_version, depends_on_key, depends_on_version)
       VALUES ($1, 1, $2, 1)`,
      [checkoutKey, catalogKey]
    );

    await assert.rejects(
      capabilities.createCapabilityProfile({
        projectId, specVersion: 99, productKey: 'store', productVersion
      }),
      /approved project specification is required/
    );

    const profile = await capabilities.createCapabilityProfile({
      projectId, specVersion: 1, productKey: 'store', productVersion
    });
    approvedProfileId = profile.id;
    assert.equal(profile.status, 'draft');

    await assert.rejects(
      capabilities.addCapability({
        profileId: profile.id, capabilityKey: 'not_registered_' + suffix,
        capabilityVersion: 1, configuration: {}
      }),
      /not registered for this product version/
    );
    await assert.rejects(
      capabilities.addCapability({
        profileId: profile.id, capabilityKey: catalogKey,
        capabilityVersion: 1, configuration: {}
      }),
      /Missing required configuration field/
    );
    await assert.rejects(
      capabilities.addCapability({
        profileId: profile.id, capabilityKey: catalogKey,
        capabilityVersion: 1, configuration: { category: 'books', apiToken: 'do-not-store' }
      }),
      /Secret material is not allowed/
    );

    await capabilities.addCapability({
      profileId: profile.id, capabilityKey: checkoutKey,
      capabilityVersion: 1, configuration: { currency: 'USD' }
    });
    await capabilities.addCapability({
      profileId: profile.id, capabilityKey: 'browse_products',
      capabilityVersion: 1, configuration: {}
    });
    await assert.rejects(
      capabilities.approveCapabilityProfile(profile.id, 'ci-manager'),
      /Missing required capability dependency/
    );

    await capabilities.addCapability({
      profileId: profile.id, capabilityKey: catalogKey,
      capabilityVersion: 1, configuration: { category: 'books' }
    });

    const approved = await capabilities.approveCapabilityProfile(profile.id, 'ci-manager');
    assert.equal(approved.status, 'approved');
    assert.match(approved.snapshot_sha256, /^[a-f0-9]{64}$/);
    assert.equal(approved.snapshot.capabilities.length, 3);
    assert.ok(approved.snapshot.capabilities.some(item => item.key === 'browse_products' && item.version === 1));

    const extraKey = 'ci_extra_' + suffix;
    await pool.query(
      `INSERT INTO capability_definitions
       (capability_key, version, display_name)
       VALUES ($1, 1, 'CI extra capability')`,
      [extraKey]
    );

    await assert.rejects(
      pool.query(
        `UPDATE capability_definitions
         SET config_schema = '{"type":"object","properties":{"changed":{"type":"boolean"}}}'::jsonb
         WHERE capability_key = $1 AND version = 1`,
        [checkoutKey]
      ),
      /Versioned capability definition content is immutable/
    );
    await assert.rejects(
      pool.query(
        `UPDATE product_catalog SET description = 'rewritten'
         WHERE product_key = 'store' AND version = $1`,
        [productVersion]
      ),
      /Versioned product definition content is immutable/
    );
    await assert.rejects(
      pool.query(
        `UPDATE product_capabilities SET required = FALSE
         WHERE product_key = 'store' AND product_version = $2
           AND capability_key = $1 AND capability_version = 1`,
        [checkoutKey, productVersion]
      ),
      /cannot be updated or deleted/
    );
    await assert.rejects(
      pool.query(
        `INSERT INTO product_capabilities
         (product_key, product_version, capability_key, capability_version)
         VALUES ('store', $2, $1, 1)`,
        [extraKey, productVersion]
      ),
      /immutable after a profile is approved/
    );
    await assert.rejects(
      pool.query(
        `INSERT INTO capability_dependencies
         (capability_key, capability_version, depends_on_key, depends_on_version)
         VALUES ($1, 1, $2, 1)`,
        [checkoutKey, extraKey]
      ),
      /cannot change after a project profile selects/
    );

    // Lifecycle status remains mutable; contract content does not.
    await pool.query(
      `UPDATE capability_definitions SET status = 'deprecated'
       WHERE capability_key = $1 AND version = 1`,
      [checkoutKey]
    );
    await pool.query(
      `UPDATE capability_definitions SET status = 'active'
       WHERE capability_key = $1 AND version = 1`,
      [checkoutKey]
    );
    await pool.query(
      `UPDATE product_catalog SET status = 'deprecated'
       WHERE product_key = 'store' AND version = $1`,
      [productVersion]
    );
    await pool.query(
      `UPDATE product_catalog SET status = 'active'
       WHERE product_key = 'store' AND version = $1`,
      [productVersion]
    );

    const loaded = await capabilities.getApprovedCapabilityProfile(projectId, 1);
    assert.equal(String(loaded.id), String(profile.id));
    assert.equal(loaded.snapshot_sha256, approved.snapshot_sha256);

    await assert.rejects(
      pool.query('UPDATE project_capability_profiles SET rejection_reason = $2 WHERE id = $1',
        [profile.id, 'mutation']),
      /immutable/
    );
    await assert.rejects(
      pool.query('UPDATE project_capability_items SET enabled = FALSE WHERE profile_id = $1',
        [profile.id]),
      /only change while their profile is draft/
    );
    await assert.rejects(
      pool.query('DELETE FROM project_capability_profiles WHERE id = $1', [profile.id]),
      /immutable/
    );

    const secondProfile = await capabilities.createCapabilityProfile({
      projectId, specVersion: 1, productKey: 'store', productVersion
    });
    rejectedProfileId = secondProfile.id;
    const rejected = await capabilities.rejectCapabilityProfile(secondProfile.id, 'Needs owner review');
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.rejectionReason, 'Needs owner review');

    const audit = await pool.query(
      `SELECT details FROM project_events
       WHERE project_id = $1 AND event_type = 'capability_profile_rejected'
       ORDER BY id DESC LIMIT 1`,
      [projectId]
    );
    assert.equal(audit.rowCount, 1);
    assert.equal(String(audit.rows[0].details.profileId), String(secondProfile.id));
    assert.equal(audit.rows[0].details.reason, 'Needs owner review');

    await assert.rejects(
      capabilities.addCapability({
        profileId: secondProfile.id, capabilityKey: catalogKey,
        capabilityVersion: 1, configuration: { category: 'books' }
      }),
      /Only an existing draft capability profile can be changed/
    );
  } finally {
    // Approved/rejected profiles are deliberately immutable; this database is a disposable CI service.
    if (pool) await pool.end();
  }
});
