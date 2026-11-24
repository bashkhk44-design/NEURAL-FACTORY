'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('native booking catalog enforces tenant ownership, idempotency, single-slot claims, expiry, and cancellation on PostgreSQL', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const { createBookingCatalog } = require('../booking-catalog');
  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const telegramUserId = String(720000000000 + Math.floor(Math.random() * 70000000000));
  let clientId;
  let projectId;
  let otherClientId;
  let otherProjectId;
  let now = Date.now();
  try {
    pool.options.ssl = false;
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [telegramUserId, 'Native booking integration']
    );
    clientId = client.rows[0].id;
    const project = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'booking', 'spec_approved') RETURNING id`,
      [clientId, 'Native booking ' + suffix]
    );
    projectId = project.rows[0].id;
    const context = {
      tenant: { clientId: String(clientId), telegramUserId },
      actor: { telegramUserId },
      project: { id: String(projectId) }
    };
    const otherTelegramUserId = String(Number(telegramUserId) + 1);
    const otherClient = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [otherTelegramUserId, 'Other booking tenant']
    );
    otherClientId = otherClient.rows[0].id;
    const otherProject = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'booking', 'spec_approved') RETURNING id`,
      [otherClientId, 'Other booking project ' + suffix]
    );
    otherProjectId = otherProject.rows[0].id;
    const otherContext = {
      tenant: { clientId: String(otherClientId), telegramUserId: otherTelegramUserId },
      actor: { telegramUserId: otherTelegramUserId },
      project: { id: String(otherProjectId) }
    };
    const catalog = createBookingCatalog({
      pool,
      authorizeOwner: async ({ actorTelegramUserId, projectId: authorizedProject }) =>
        actorTelegramUserId === telegramUserId && authorizedProject === String(projectId),
      clock: () => now
    });
    const serviceId = 'consult-' + suffix;
    await catalog.createService({
      context, serviceId, title: 'Consultation', durationMinutes: 30,
      amountMinor: 1500, currency: 'TRY'
    });
    const slotId = 'slot-' + suffix;
    const startsAt = new Date(now + 3_600_000).toISOString();
    const endsAt = new Date(now + 5_400_000).toISOString();
    const slot = await catalog.createSlot({ context, serviceId, slotId, startsAt, endsAt });
    assert.equal(slot.slotId, slotId);
    assert.equal(Number(slot.amountMinor), 1500);

    assert.deepEqual(await catalog.searchAvailability({
      context, serviceId, from: new Date(now).toISOString(),
      to: new Date(now + 86_400_000).toISOString()
    }).then(rows => rows.map(row => row.slotId)), [slotId]);

    const keys = ['booking-concurrent-0001', 'booking-concurrent-0002'];
    const results = await Promise.all(keys.map(idempotencyKey =>
      catalog.reserveSlot({ context, serviceId, slotId, idempotencyKey })
    ));
    assert.equal(results.filter(item => item.status === 'held').length, 1);
    assert.equal(results.filter(item => item.status === 'unavailable').length, 1);
    const held = results.find(item => item.status === 'held');
    const retry = await catalog.reserveSlot({
      context, serviceId, slotId, idempotencyKey: keys[results.indexOf(held)]
    });
    assert.equal(retry.holdReference, held.holdReference);

    assert.equal((await catalog.getReservationStatus({
      context: otherContext, holdReference: held.holdReference
    })).status, 'not_found');
    assert.equal((await catalog.confirmHold({
      context: otherContext, holdReference: held.holdReference
    })).status, 'rejected');
    assert.equal((await catalog.cancelReservation({
      context: otherContext, holdReference: held.holdReference
    })).status, 'rejected');

    await assert.rejects(catalog.createSlot({
      context, serviceId, slotId, startsAt: new Date(now + 7_200_000).toISOString(),
      endsAt: new Date(now + 9_000_000).toISOString()
    }), /active reservation cannot be edited/);

    const confirmed = await catalog.confirmHold({ context, holdReference: held.holdReference });
    assert.equal(confirmed.status, 'confirmed');
    assert.ok(confirmed.bookingReference);
    assert.equal((await catalog.getReservationStatus({
      context, bookingReference: confirmed.bookingReference
    })).status, 'confirmed');
    assert.deepEqual(await catalog.searchAvailability({
      context, serviceId, from: new Date(now).toISOString(),
      to: new Date(now + 86_400_000).toISOString()
    }), []);

    assert.equal((await catalog.cancelReservation({
      context, bookingReference: confirmed.bookingReference
    })).status, 'cancelled');
    assert.equal((await catalog.getReservationStatus({
      context, bookingReference: confirmed.bookingReference
    })).status, 'cancelled');
    assert.equal((await catalog.searchAvailability({
      context, serviceId, from: new Date(now).toISOString(),
      to: new Date(now + 86_400_000).toISOString()
    })).length, 1);

    const secondSlotId = 'slot-expire-' + suffix;
    await catalog.createSlot({
      context, serviceId, slotId: secondSlotId,
      startsAt: new Date(now + 10_800_000).toISOString(),
      endsAt: new Date(now + 12_600_000).toISOString()
    });
    const expiring = await catalog.reserveSlot({
      context, serviceId, slotId: secondSlotId, idempotencyKey: 'booking-expire-' + suffix
    });
    assert.equal(expiring.status, 'held');
    now += 6 * 60 * 1000;
    assert.equal((await catalog.getReservationStatus({
      context, holdReference: expiring.holdReference
    })).status, 'expired');
    assert.equal((await catalog.confirmHold({
      context, holdReference: expiring.holdReference
    })).status, 'rejected');

    await assert.rejects(catalog.reserveSlot({
      context, serviceId, slotId: secondSlotId, idempotencyKey: keys[results.indexOf(held)]
    }), /reused for a different slot/);

    const nearTermSlotId = 'slot-near-term-' + suffix;
    await catalog.createSlot({
      context, serviceId, slotId: nearTermSlotId,
      startsAt: new Date(now + 2 * 60 * 1000).toISOString(),
      endsAt: new Date(now + 32 * 60 * 1000).toISOString()
    });
    const nearTermHold = await catalog.reserveSlot({
      context, serviceId, slotId: nearTermSlotId,
      idempotencyKey: 'booking-near-term-' + suffix
    });
    assert.equal(nearTermHold.status, 'held');
    now += 3 * 60 * 1000;
    assert.equal((await catalog.confirmHold({
      context, holdReference: nearTermHold.holdReference
    })).status, 'rejected');
    assert.equal((await catalog.getReservationStatus({
      context, holdReference: nearTermHold.holdReference
    })).status, 'expired');
  } finally {
    if (projectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    if (otherProjectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [otherProjectId]);
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    if (otherClientId) await pool.query('DELETE FROM clients WHERE id = $1', [otherClientId]);
  }
});
