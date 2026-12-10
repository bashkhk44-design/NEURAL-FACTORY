'use strict';

const { pool } = require('./db');

async function prepareCustomerEstimateDelivery({ estimateId, estimateSha256, customerTelegramId, chunks }) {
  if (!/^\d+$/.test(String(estimateId || '')) ||
      !/^[a-f0-9]{64}$/.test(String(estimateSha256 || '')) ||
      !/^\d+$/.test(String(customerTelegramId || '')) ||
      !Array.isArray(chunks) || chunks.length < 1 || chunks.length > 100 ||
      chunks.some(chunk => typeof chunk !== 'string' || chunk.length < 1 || chunk.length > 3500)) {
    throw new TypeError('Customer estimate delivery envelope is invalid');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (let index = 0; index < chunks.length; index++) {
      await client.query(`
        INSERT INTO project_customer_estimate_delivery_parts
          (estimate_id, estimate_sha256, customer_telegram_id, part_index, part_count, message_text)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (estimate_id, part_index) DO NOTHING
      `, [estimateId, estimateSha256, customerTelegramId, index, chunks.length, chunks[index]]);
    }
    const stored = await client.query(`
      SELECT estimate_sha256, customer_telegram_id, part_index, part_count, message_text
      FROM project_customer_estimate_delivery_parts
      WHERE estimate_id = $1
      ORDER BY part_index
      FOR UPDATE
    `, [estimateId]);
    if (stored.rowCount !== chunks.length || stored.rows.some((row, index) =>
      row.estimate_sha256 !== estimateSha256 ||
      String(row.customer_telegram_id) !== String(customerTelegramId) ||
      Number(row.part_index) !== index ||
      Number(row.part_count) !== chunks.length ||
      row.message_text !== chunks[index])) {
      throw new Error('Stored customer estimate delivery does not match the saved estimate');
    }
    await client.query('COMMIT');
    return stored.rows;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    client.release();
  }
}

async function deliverCustomerEstimate({ estimateId, estimateSha256, customerTelegramId, chunks, sendMessage, finalReplyMarkup }) {
  if (typeof sendMessage !== 'function') throw new TypeError('sendMessage is required');
  await prepareCustomerEstimateDelivery({ estimateId, estimateSha256, customerTelegramId, chunks });

  // A process that stopped while sending cannot know whether Telegram accepted the message.
  await pool.query(`
    UPDATE project_customer_estimate_delivery_parts
    SET status = 'uncertain', updated_at = NOW()
    WHERE estimate_id = $1 AND status = 'sending'
  `, [estimateId]);

  const result = await pool.query(`
    SELECT part_index, part_count, message_text, status
    FROM project_customer_estimate_delivery_parts
    WHERE estimate_id = $1
    ORDER BY part_index
  `, [estimateId]);

  let confirmed = 0;
  for (const part of result.rows) {
    if (part.status === 'confirmed') {
      confirmed++;
      continue;
    }
    if (part.status === 'uncertain' || part.status === 'sending') {
      return { status: 'blocked_uncertain', confirmed, total: chunks.length, blockedPart: Number(part.part_index) };
    }
    if (part.status !== 'pending') {
      return { status: 'blocked_invalid_state', confirmed, total: chunks.length, blockedPart: Number(part.part_index) };
    }

    const claimed = await pool.query(`
      UPDATE project_customer_estimate_delivery_parts
      SET status = 'sending', attempted_at = NOW(), updated_at = NOW()
      WHERE estimate_id = $1 AND part_index = $2 AND status = 'pending'
      RETURNING part_index
    `, [estimateId, part.part_index]);
    if (claimed.rowCount !== 1) {
      return { status: 'blocked_concurrent', confirmed, total: chunks.length, blockedPart: Number(part.part_index) };
    }

    try {
      const options = Number(part.part_index) === Number(part.part_count) - 1 && finalReplyMarkup
        ? { reply_markup: finalReplyMarkup } : {};
      const sent = await sendMessage(String(customerTelegramId), part.message_text, options);
      const messageId = Number.isSafeInteger(sent?.message_id) ? sent.message_id : null;
      const persisted = await pool.query(`
        UPDATE project_customer_estimate_delivery_parts
        SET status = 'confirmed', telegram_message_id = $3,
            confirmed_at = NOW(), updated_at = NOW()
        WHERE estimate_id = $1 AND part_index = $2 AND status = 'sending'
      `, [estimateId, part.part_index, messageId]);
      if (persisted.rowCount !== 1) {
        return { status: 'blocked_uncertain', confirmed, total: chunks.length, blockedPart: Number(part.part_index) };
      }
      confirmed++;
    } catch (error) {
      await pool.query(`
        UPDATE project_customer_estimate_delivery_parts
        SET status = 'uncertain', updated_at = NOW()
        WHERE estimate_id = $1 AND part_index = $2 AND status = 'sending'
      `, [estimateId, part.part_index]);
      return { status: 'blocked_uncertain', confirmed, total: chunks.length, blockedPart: Number(part.part_index) };
    }
  }
  return { status: 'delivered', confirmed, total: chunks.length };
}

module.exports = { prepareCustomerEstimateDelivery, deliverCustomerEstimate };
