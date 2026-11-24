'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('project staff grants are tenant-scoped, permission-scoped, revocable, and audited on PostgreSQL', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { createProjectStaffRepository } = require('../project-staff-repository');
  const { createProductEngineTelegramAuthorizers } = require('../product-engine-telegram-authorizers');
  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const ownerTelegramUserId = String(740000000000 + Math.floor(Math.random() * 50000000000));
  const staffTelegramUserId = String(Number(ownerTelegramUserId) + 1);
  let clientId;
  let projectId;
  let otherClientId;
  let otherProjectId;
  try {
    pool.options.ssl = false;
    const owner = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [ownerTelegramUserId, 'Staff owner']
    );
    clientId = owner.rows[0].id;
    const project = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'support', 'spec_approved') RETURNING id`,
      [clientId, 'Staff project ' + suffix]
    );
    projectId = project.rows[0].id;

    const otherOwnerId = String(Number(ownerTelegramUserId) + 2);
    const otherOwner = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [otherOwnerId, 'Other staff owner']
    );
    otherClientId = otherOwner.rows[0].id;
    const otherProject = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'support', 'spec_approved') RETURNING id`,
      [otherClientId, 'Other staff project ' + suffix]
    );
    otherProjectId = otherProject.rows[0].id;

    const context = {
      tenant: { clientId: String(clientId), telegramUserId: ownerTelegramUserId },
      actor: { telegramUserId: ownerTelegramUserId },
      project: { id: String(projectId) }
    };
    const otherContext = {
      tenant: { clientId: String(otherClientId), telegramUserId: otherOwnerId },
      actor: { telegramUserId: otherOwnerId },
      project: { id: String(otherProjectId) }
    };
    const authorizeOwner = async ({ context: supplied, actorTelegramUserId, projectId: targetProject }) =>
      supplied?.tenant?.telegramUserId === actorTelegramUserId &&
      supplied?.actor?.telegramUserId === actorTelegramUserId &&
      supplied?.project?.id === targetProject &&
      actorTelegramUserId === ownerTelegramUserId;
    const staff = createProjectStaffRepository({ pool, authorizeOwner });
    const grants = await staff.grantStaff({
      context, telegramUserId: staffTelegramUserId,
      permissions: ['support.reply', 'services.manage', 'topups.manage', 'payments.manage']
    });
    assert.equal(grants.isActive, true);
    assert.deepEqual(grants.permissions, ['payments.manage', 'services.manage', 'support.reply', 'topups.manage']);
    assert.equal(await staff.authorize({
      ...context, actor: { telegramUserId: staffTelegramUserId }
    }, 'support.reply'), true);
    assert.equal(await staff.authorize({
      ...context, actor: { telegramUserId: staffTelegramUserId }
    }, 'services.manage'), true);
    assert.equal(await staff.authorize({
      ...context, actor: { telegramUserId: staffTelegramUserId }
    }, 'topups.manage'), true);
    assert.equal(await staff.authorize({
      ...context, actor: { telegramUserId: staffTelegramUserId }
    }, 'payments.manage'), true);
    assert.equal(await staff.authorize({
      ...context, actor: { telegramUserId: staffTelegramUserId }
    }, 'store.manage'), false);
    assert.equal(await staff.authorize({
      ...otherContext, actor: { telegramUserId: staffTelegramUserId }
    }, 'support.reply'), false);

    const auth = createProductEngineTelegramAuthorizers({
      adminId: ownerTelegramUserId, staffRepository: staff
    });
    assert.equal(await auth.authorizeActor({
      from: { id: Number(staffTelegramUserId) },
      chat: { id: Number(staffTelegramUserId), type: 'private' }
    }, {
      role: 'staff', projectId: String(projectId),
      actorTelegramUserId: staffTelegramUserId
    }), true);

    await assert.rejects(staff.grantStaff({
      context: { ...context, actor: { telegramUserId: '9999' } },
      telegramUserId: String(Number(staffTelegramUserId) + 1),
      permissions: ['support.reply']
    }), /verified project owner/);
    await assert.rejects(staff.grantStaff({
      context, telegramUserId: String(Number(staffTelegramUserId) + 1),
      permissions: ['payments.success']
    }), /unsupported values/);

    const listed = await staff.listStaff({ context });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].telegramUserId, staffTelegramUserId);
    const revoked = await staff.revokeStaff({ context, telegramUserId: staffTelegramUserId });
    assert.equal(revoked.revoked, true);
    assert.equal(await staff.authorize({
      ...context, actor: { telegramUserId: staffTelegramUserId }
    }, 'support.reply'), false);
    assert.equal((await staff.revokeStaff({ context, telegramUserId: staffTelegramUserId })).revoked, false);

    const audit = await pool.query(
      `SELECT event_type FROM project_events
       WHERE project_id = $1 AND event_type IN ('project_staff.granted','project_staff.revoked')`,
      [projectId]
    );
    assert.equal(audit.rows.filter(row => row.event_type === 'project_staff.granted').length, 1);
    assert.equal(audit.rows.filter(row => row.event_type === 'project_staff.revoked').length, 1);
  } finally {
    if (projectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    if (otherProjectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [otherProjectId]);
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    if (otherClientId) await pool.query('DELETE FROM clients WHERE id = $1', [otherClientId]);
  }
});
