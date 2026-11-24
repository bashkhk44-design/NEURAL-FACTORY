'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('support tickets persist and only project-granted staff can reply, with revocation enforced', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { createProductEngineRecords } = require('../product-engine-records');
  const { createProjectStaffRepository } = require('../project-staff-repository');
  const { createSupportWorkflow } = require('../product-engine-workflows/support');
  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const ownerTelegramUserId = String(770000000000 + Math.floor(Math.random() * 20000000000));
  const staffTelegramUserId = String(Number(ownerTelegramUserId) + 1);
  let clientId;
  let projectId;
  let otherClientId;
  let otherProjectId;
  try {
    pool.options.ssl = false;
    const owner = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [ownerTelegramUserId, 'Support owner']
    );
    clientId = owner.rows[0].id;
    const project = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'support', 'spec_approved') RETURNING id`,
      [clientId, 'Support project ' + suffix]
    );
    projectId = project.rows[0].id;
    const otherOwnerId = String(Number(ownerTelegramUserId) + 2);
    const other = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [otherOwnerId, 'Other support owner']
    );
    otherClientId = other.rows[0].id;
    const otherProject = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'support', 'spec_approved') RETURNING id`,
      [otherClientId, 'Other support project ' + suffix]
    );
    otherProjectId = otherProject.rows[0].id;

    const ownerContext = {
      tenant: { clientId: String(clientId), telegramUserId: ownerTelegramUserId },
      actor: { telegramUserId: ownerTelegramUserId },
      project: { id: String(projectId) }
    };
    const customerContext = {
      ...ownerContext,
      actor: { telegramUserId: '880000000001' }
    };
    const staffContext = {
      ...ownerContext,
      actor: { telegramUserId: staffTelegramUserId }
    };
    const otherContext = {
      tenant: { clientId: String(otherClientId), telegramUserId: otherOwnerId },
      actor: { telegramUserId: staffTelegramUserId },
      project: { id: String(otherProjectId) }
    };
    const authorizeOwner = async ({ context: supplied, actorTelegramUserId, projectId: target }) =>
      supplied?.tenant?.telegramUserId === actorTelegramUserId &&
      supplied?.actor?.telegramUserId === actorTelegramUserId &&
      supplied?.project?.id === target &&
      actorTelegramUserId === ownerTelegramUserId;
    const staff = createProjectStaffRepository({ pool, authorizeOwner });
    const workflow = createSupportWorkflow({
      records: createProductEngineRecords({ pool }),
      authorizeStaff: (context) => staff.authorize(context, 'support.reply')
    });

    const opened = await workflow.handle({
      action: 'open_ticket', context: customerContext,
      payload: {
        subject: 'Cannot access account', category: 'account',
        message: 'Login fails after password reset',
        idempotencyKey: 'support-open-' + suffix
      }
    });
    assert.equal(opened.ticket.status, 'open');
    const ticketId = String(opened.ticket.id);

    const replayedOpen = await workflow.handle({
      action: 'open_ticket', context: customerContext,
      payload: {
        subject: 'Cannot access account', category: 'account',
        message: 'Login fails after password reset',
        idempotencyKey: 'support-open-' + suffix
      }
    });
    assert.equal(replayedOpen.created, false);
    assert.equal(String(replayedOpen.ticket.id), ticketId);
    await assert.rejects(workflow.handle({
      action: 'open_ticket', context: customerContext,
      payload: {
        subject: 'Cannot access account', category: 'account',
        message: 'A different initial message must not be silently accepted',
        idempotencyKey: 'support-open-' + suffix
      }
    }), /already used for a different request/);

    await assert.rejects(workflow.handle({
      action: 'staff_reply',
      context: { ...ownerContext, actor: { telegramUserId: String(Number(staffTelegramUserId) + 1) } },
      payload: { ticketId, message: 'Unauthorized reply', idempotencyKey: 'support-reply-no-' + suffix }
    }), /Verified support staff authorization/);

    await staff.grantStaff({
      context: ownerContext, telegramUserId: staffTelegramUserId,
      permissions: ['support.reply']
    });
    const replied = await workflow.handle({
      action: 'staff_reply', context: staffContext,
      payload: {
        ticketId, message: 'We are checking the account now',
        idempotencyKey: 'support-reply-yes-' + suffix
      }
    });
    assert.equal(replied.message.payload.senderType, 'staff');
    const detail = await workflow.handle({
      action: 'get_ticket', context: customerContext, payload: { ticketId }
    });
    assert.equal(detail.ticket.status, 'answered');
    assert.equal(detail.messages.length, 2);

    await assert.rejects(workflow.handle({
      action: 'staff_reply', context: otherContext,
      payload: { ticketId, message: 'Cross-project reply', idempotencyKey: 'support-cross-' + suffix }
    }), /Verified support staff authorization/);

    await staff.revokeStaff({ context: ownerContext, telegramUserId: staffTelegramUserId });
    await assert.rejects(workflow.handle({
      action: 'staff_reply', context: staffContext,
      payload: { ticketId, message: 'Reply after revocation', idempotencyKey: 'support-revoked-' + suffix }
    }), /Verified support staff authorization/);
  } finally {
    if (projectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    if (otherProjectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [otherProjectId]);
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    if (otherClientId) await pool.query('DELETE FROM clients WHERE id = $1', [otherClientId]);
  }
});
