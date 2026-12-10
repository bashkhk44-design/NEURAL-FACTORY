'use strict';

const crypto = require('node:crypto');
const { pool } = require('./db');
const { assertAuthorizedManager } = require('./project-authorization');

function estimateFingerprint(estimate) {
  return crypto.createHash('sha256').update(JSON.stringify(estimate)).digest('hex');
}

async function initProjectCustomerEstimatesDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS project_customer_estimates (
      id BIGSERIAL PRIMARY KEY,
      project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
      spec_version INTEGER NOT NULL,
      estimate_version INTEGER NOT NULL,
      estimate JSONB NOT NULL,
      estimate_sha256 TEXT NOT NULL CHECK (estimate_sha256 ~ '^[a-f0-9]{64}$'),
      status TEXT NOT NULL DEFAULT 'pending_customer'
        CHECK (status IN ('pending_customer', 'approved', 'rejected')),
      created_by_manager TEXT NOT NULL,
      customer_decided_by TEXT,
      customer_decided_at TIMESTAMPTZ,
      execution_authorized_by TEXT,
      execution_authorized_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (project_id, spec_version, estimate_version)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS project_customer_estimates_current_idx
    ON project_customer_estimates(project_id, spec_version, estimate_version DESC)
  `);
}

async function saveProjectCustomerEstimate({ projectId, specVersion, estimate, adminTelegramId }) {
  assertAuthorizedManager(adminTelegramId);
  if (!/^\d+$/.test(String(projectId || '')) ||
      !Number.isInteger(Number(specVersion)) || Number(specVersion) < 1 ||
      !estimate || estimate.schemaVersion !== 1 || estimate.status !== 'ready_for_customer_review' || estimate.customerApprovalAllowed !== true) {
    throw new Error('بيانات تقدير المشروع غير صالحة.');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query(`
      SELECT p.id
      FROM client_projects p
      JOIN project_specs s ON s.project_id = p.id
      WHERE p.id = $1 AND p.status = 'spec_approved'
        AND s.version = $2 AND s.status = 'approved'
        AND EXISTS (SELECT 1 FROM clients c WHERE c.id = p.client_id)
      FOR UPDATE OF p
    `, [projectId, specVersion]);
    if (!current.rowCount) throw new Error('المشروع أو إصدار المواصفات لم يعد صالحاً للتقدير.');
    const versionResult = await client.query(`
      SELECT COALESCE(MAX(estimate_version), 0) + 1 AS next_version
      FROM project_customer_estimates
      WHERE project_id = $1 AND spec_version = $2
    `, [projectId, specVersion]);
    const estimateVersion = Number(versionResult.rows[0].next_version);
    const saved = await client.query(`
      INSERT INTO project_customer_estimates
        (project_id, spec_version, estimate_version, estimate, estimate_sha256, status, created_by_manager)
      VALUES ($1, $2, $3, $4::jsonb, $5, 'pending_customer', $6)
      RETURNING *
    `, [
      projectId, specVersion, estimateVersion, JSON.stringify(estimate),
      estimateFingerprint(estimate), String(adminTelegramId)
    ]);
    await client.query('COMMIT');
    return saved.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function decideProjectCustomerEstimate({ estimateId, telegramUserId, decision }) {
  if (!/^\d+$/.test(String(estimateId || '')) ||
      !/^\d+$/.test(String(telegramUserId || '')) ||
      !['approved', 'rejected'].includes(decision)) {
    throw new Error('قرار العميل غير صالح.');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query(`
      SELECT e.*, p.id AS current_project_id, s.version AS current_spec_version
      FROM project_customer_estimates e
      JOIN client_projects p ON p.id = e.project_id
      JOIN clients c ON c.id = p.client_id
      JOIN LATERAL (
        SELECT version FROM project_specs
        WHERE project_id = p.id AND status = 'approved'
        ORDER BY version DESC LIMIT 1
      ) s ON TRUE
      WHERE e.id = $1 AND c.telegram_user_id = $2
        AND e.estimate_version = (
          SELECT MAX(latest.estimate_version)
          FROM project_customer_estimates latest
          WHERE latest.project_id = e.project_id AND latest.spec_version = e.spec_version
        )
      FOR UPDATE OF e, p
    `, [estimateId, String(telegramUserId)]);
    if (!current.rowCount) throw new Error('التقدير غير موجود أو لا يخص هذا العميل.');
    const estimate = current.rows[0];
    if (Number(estimate.spec_version) !== Number(estimate.current_spec_version)) {
      throw new Error('هذا التقدير قديم ولا يطابق آخر مواصفات معتمدة.');
    }
    if (estimate.status !== 'pending_customer') {
      if (estimate.status === decision) {
        await client.query('COMMIT');
        return estimate;
      }
      throw new Error('تم حسم هذا التقدير مسبقاً ولا يمكن تغيير القرار.');
    }
    const updated = await client.query(`
      UPDATE project_customer_estimates
      SET status = $2, customer_decided_by = $3,
          customer_decided_at = NOW(), updated_at = NOW()
      WHERE id = $1 AND status = 'pending_customer'
      RETURNING *
    `, [estimateId, decision, String(telegramUserId)]);
    await client.query('COMMIT');
    return updated.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function authorizeProjectExecution({ estimateId, telegramUserId }) {
  if (!/^\d+$/.test(String(estimateId || '')) ||
      !/^\d+$/.test(String(telegramUserId || ''))) {
    throw new Error('بيانات تفويض التنفيذ غير صالحة.');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query(`
      SELECT e.*, s.version AS current_spec_version
      FROM project_customer_estimates e
      JOIN client_projects p ON p.id = e.project_id
      JOIN clients c ON c.id = p.client_id
      JOIN LATERAL (
        SELECT version FROM project_specs
        WHERE project_id = p.id AND status = 'approved'
        ORDER BY version DESC LIMIT 1
      ) s ON TRUE
      WHERE e.id = $1 AND c.telegram_user_id = $2
        AND e.estimate_version = (
          SELECT MAX(latest.estimate_version)
          FROM project_customer_estimates latest
          WHERE latest.project_id = e.project_id AND latest.spec_version = e.spec_version
        )
      FOR UPDATE OF e, p
    `, [estimateId, String(telegramUserId)]);
    if (!current.rowCount) throw new Error('التقدير غير موجود أو لا يخص هذا العميل.');
    const estimate = current.rows[0];
    if (estimate.status !== 'approved' ||
        Number(estimate.spec_version) !== Number(estimate.current_spec_version)) {
      throw new Error('لا يمكن تفويض التنفيذ قبل موافقة العميل على تقدير مطابق لآخر المواصفات.');
    }
    if (estimate.execution_authorized_at) {
      await client.query('COMMIT');
      return estimate;
    }
    const updated = await client.query(`
      UPDATE project_customer_estimates
      SET execution_authorized_by = $2, execution_authorized_at = NOW(), updated_at = NOW()
      WHERE id = $1 AND status = 'approved'
      RETURNING *
    `, [estimateId, String(telegramUserId)]);
    await client.query('COMMIT');
    return updated.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function getProjectCustomerEstimateForResend({ estimateId, adminTelegramId }) {
  assertAuthorizedManager(adminTelegramId);
  if (!/^[0-9]+$/.test(String(estimateId || ''))) {
    throw new Error('رقم التقدير غير صالح.');
  }
  const result = await pool.query(`
    SELECT e.*, c.telegram_user_id AS customer_telegram_id
    FROM project_customer_estimates e
    JOIN client_projects p ON p.id = e.project_id
    JOIN clients c ON c.id = p.client_id
    JOIN LATERAL (
      SELECT version
      FROM project_specs
      WHERE project_id = p.id AND status = 'approved'
      ORDER BY version DESC
      LIMIT 1
    ) current_spec ON TRUE
    WHERE e.id = $1
      AND p.status = 'spec_approved'
      AND e.status = 'pending_customer'
      AND e.spec_version = current_spec.version
      AND e.estimate_version = (
        SELECT MAX(latest.estimate_version)
        FROM project_customer_estimates latest
        WHERE latest.project_id = e.project_id
          AND latest.spec_version = e.spec_version
      )
    LIMIT 1
  `, [estimateId]);
  if (!result.rowCount) {
    throw new Error('التقدير لم يعد صالحاً لإعادة الإرسال؛ ربما تغيرت المواصفات أو حُسم القرار.');
  }
  return result.rows[0];
}

async function getProjectCustomerExecutionAuthorization({ projectId, specVersion, adminTelegramId }) {
  assertAuthorizedManager(adminTelegramId);
  const result = await pool.query(`
    SELECT latest.id, latest.estimate_version, latest.estimate_sha256,
           latest.status, latest.execution_authorized_at
    FROM (
      SELECT id, estimate_version, estimate_sha256, status, execution_authorized_at
      FROM project_customer_estimates
      WHERE project_id = $1 AND spec_version = $2
      ORDER BY estimate_version DESC
      LIMIT 1
    ) latest
    WHERE latest.status = 'approved'
      AND latest.execution_authorized_at IS NOT NULL
  `, [projectId, specVersion]);
  return result.rows[0] || null;
}

module.exports = {
  initProjectCustomerEstimatesDatabase,
  saveProjectCustomerEstimate,
  decideProjectCustomerEstimate,
  authorizeProjectExecution,
  getProjectCustomerExecutionAuthorization,
  getProjectCustomerEstimateForResend
};
