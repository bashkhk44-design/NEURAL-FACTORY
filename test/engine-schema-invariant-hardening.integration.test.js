'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('engine schema hardening enforces staff allowlists, payment record types, and BIGINT executor IDs', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const { pool } = require('../db');
  const suffix = String(Date.now()) + String(Math.floor(Math.random() * 100000));
  const telegramUserId = String(760000000000 + Math.floor(Math.random() * 50000000000));
  let clientId;
  let projectId;

  try {
    pool.options.ssl = false;
    const client = await pool.query(
      'INSERT INTO clients (telegram_user_id, first_name) VALUES ($1, $2) RETURNING id',
      [telegramUserId, 'Schema hardening integration']
    );
    clientId = client.rows[0].id;
    const project = await pool.query(
      `INSERT INTO client_projects (client_id, name, business_type, status)
       VALUES ($1, $2, 'payments', 'spec_approved') RETURNING id`,
      [clientId, 'Schema hardening ' + suffix]
    );
    projectId = project.rows[0].id;

    await assert.rejects(pool.query(
      `INSERT INTO project_staff (
         project_id, client_id, telegram_user_id, permissions,
         granted_by_telegram_user_id
       ) VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [projectId, clientId, String(Number(telegramUserId) + 1),
        JSON.stringify(['payments.success']), telegramUserId]
    ), /project_staff_permissions_check_v4/);

    await assert.rejects(pool.query(
      `INSERT INTO project_staff (
         project_id, client_id, telegram_user_id, permissions,
         granted_by_telegram_user_id
       ) VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [projectId, clientId, String(Number(telegramUserId) + 2),
        JSON.stringify(['payments.manage', 'payments.manage']), telegramUserId]
    ), /project_staff_permissions_check_v4/);

    const staff = await pool.query(
      `INSERT INTO project_staff (
         project_id, client_id, telegram_user_id, permissions,
         granted_by_telegram_user_id
       ) VALUES ($1, $2, $3, $4::jsonb, $5)
       RETURNING id`,
      [projectId, clientId, String(Number(telegramUserId) + 3),
        JSON.stringify(['payments.manage', 'support.reply']), telegramUserId]
    );
    assert.equal(staff.rowCount, 1);

    const storeRecord = await pool.query(
      `INSERT INTO product_engine_records (
         project_id, client_id, product_key, record_type, status, payload, result
       ) VALUES ($1, $2, 'store', 'store_order', 'awaiting_payment', '{}'::jsonb, '{}'::jsonb)
       RETURNING id`,
      [projectId, clientId]
    );
    await assert.rejects(pool.query(
      `INSERT INTO manual_payment_intents (
         project_id, client_id, payment_record_id, idempotency_key,
         provider_reference, amount_minor, currency, status
       ) VALUES ($1, $2, $3, $4, $5, 1000, 'TRY', 'pending')`,
      [projectId, clientId, storeRecord.rows[0].id,
        'wrong-type-' + suffix, 'wrong-type-provider-' + suffix]
    ), /manual_payment_intents_request_owner_fk/);

    const paymentRecord = await pool.query(
      `INSERT INTO product_engine_records (
         project_id, client_id, product_key, record_type, status, payload, result
       ) VALUES ($1, $2, 'payments', 'payment', 'pending', '{}'::jsonb, '{}'::jsonb)
       RETURNING id`,
      [projectId, clientId]
    );
    const paymentIntent = await pool.query(
      `INSERT INTO manual_payment_intents (
         project_id, client_id, payment_record_id, idempotency_key,
         provider_reference, amount_minor, currency, status
       ) VALUES ($1, $2, $3, $4, $5, 1000, 'TRY', 'pending')
       RETURNING id, payment_product_key, payment_record_type`,
      [projectId, clientId, paymentRecord.rows[0].id,
        'valid-type-' + suffix, 'valid-type-provider-' + suffix]
    );
    assert.equal(paymentIntent.rows[0].payment_product_key, 'payments');
    assert.equal(paymentIntent.rows[0].payment_record_type, 'payment');

    const serviceActorType = await pool.query(
      `SELECT data_type
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'service_work_items'
         AND column_name = 'updated_by_telegram_user_id'`
    );
    assert.equal(serviceActorType.rows[0]?.data_type, 'bigint');

    const constraint = await pool.query(
      `SELECT pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
       WHERE conrelid = 'public.service_work_items'::regclass
         AND conname = 'service_work_items_updated_by_telegram_user_id_check'`
    );
    assert.match(constraint.rows[0]?.definition || '', /> 0/);
  } finally {
    if (projectId) await pool.query('DELETE FROM client_projects WHERE id = $1', [projectId]);
    if (clientId) await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
  }
});
