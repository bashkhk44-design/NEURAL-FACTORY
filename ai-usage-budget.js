'use strict';

const crypto = require('node:crypto');

const DEFAULT_MAX_OUTPUT_TOKENS = 12000;
const RESERVATION_TTL_MINUTES = 10;

function createBudgetError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 2);
}

function parseModelPricing(env = process.env) {
  const raw = env.AI_MODEL_PRICING_JSON;
  if (!raw) return Object.freeze({});
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw createBudgetError('AI_BUDGET_PRICING_INVALID', 'AI_MODEL_PRICING_JSON is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createBudgetError('AI_BUDGET_PRICING_INVALID', 'AI_MODEL_PRICING_JSON must be an object.');
  }

  const normalized = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!key.includes(':') || !value || typeof value !== 'object' ||
        !Number.isFinite(Number(value.inputPerMillionUsd)) ||
        !Number.isFinite(Number(value.outputPerMillionUsd)) ||
        Number(value.inputPerMillionUsd) < 0 ||
        Number(value.outputPerMillionUsd) < 0) {
      throw createBudgetError('AI_BUDGET_PRICING_INVALID', 'Every model price must define non-negative inputPerMillionUsd and outputPerMillionUsd values.');
    }
    normalized[key] = Object.freeze({
      inputPerMillionUsd: Number(value.inputPerMillionUsd),
      outputPerMillionUsd: Number(value.outputPerMillionUsd)
    });
  }
  return Object.freeze(normalized);
}

function getModelPricing(provider, model, env = process.env) {
  const pricing = parseModelPricing(env);
  return pricing[provider + ':' + model] || null;
}

function calculateCostUsd({ inputTokens, outputTokens, pricing }) {
  if (!pricing) return null;
  const input = Math.max(0, Number(inputTokens) || 0);
  const output = Math.max(0, Number(outputTokens) || 0);
  return (input * pricing.inputPerMillionUsd + output * pricing.outputPerMillionUsd) / 1000000;
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = usage.prompt_tokens ?? usage.input_tokens ??
    usage.promptTokenCount ?? usage.inputTokenCount ??
    usage.total_input_tokens ?? usage.totalInputTokens ?? usage.input_tokens_count;
  const output = usage.completion_tokens ?? usage.output_tokens ??
    usage.candidatesTokenCount ?? usage.outputTokenCount ??
    usage.total_output_tokens ?? usage.totalOutputTokens ?? usage.output_tokens_count;
  const thought = Number(usage.total_thought_tokens ?? usage.totalThoughtTokens ?? 0);
  const inputTokens = Number(input);
  const outputTokens = Number(output) + thought;
  if (!Number.isFinite(inputTokens) || !Number.isFinite(outputTokens) ||
      inputTokens < 0 || outputTokens < 0) return null;
  return { inputTokens, outputTokens, source: 'provider' };
}

function createAiUsageBudgetService({ pool, env = process.env }) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool is required for AI usage accounting.');
  }

  async function reserve({ projectId, requestId = crypto.randomUUID(), provider, model, stage, input, maxOutputTokens: requestedMaxOutputTokens }) {
    if (!/^\d+$/.test(String(projectId || ''))) return null;

    const pricing = getModelPricing(provider, model, env);
    const inputTokens = estimateTokens(input);
    const maxOutputTokens = Math.max(1, Math.min(
      12000,
      Number.parseInt(requestedMaxOutputTokens || env.AI_BUDGET_MAX_OUTPUT_TOKENS || DEFAULT_MAX_OUTPUT_TOKENS, 10) || DEFAULT_MAX_OUTPUT_TOKENS
    ));
    const reservedCost = pricing
      ? calculateCostUsd({ inputTokens, outputTokens: maxOutputTokens, pricing })
      : null;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const project = await client.query(
        'SELECT id, client_id FROM client_projects WHERE id = $1',
        [String(projectId)]
      );
      if (!project.rowCount) {
        throw createBudgetError('AI_USAGE_PROJECT_NOT_FOUND', 'AI usage accounting requires an existing project.');
      }

      const budgetResult = await client.query(
        'SELECT budget_usd, reserved_usd, enabled FROM project_ai_budgets WHERE project_id = $1 FOR UPDATE',
        [String(projectId)]
      );
      const budget = budgetResult.rows[0];
      const budgetEnabled = Boolean(budget && budget.enabled);

      if (budgetEnabled) {
        if (!pricing || reservedCost === null) {
          throw createBudgetError(
            'AI_BUDGET_PRICING_REQUIRED',
            'AI project budget is enabled, but an exact provider/model price is not configured.'
          );
        }

        const expired = await client.query(
          `SELECT id, reserved_cost
           FROM project_ai_budget_reservations
           WHERE project_id = $1 AND status = 'reserved' AND expires_at <= NOW()
           FOR UPDATE SKIP LOCKED`,
          [String(projectId)]
        );
        const expiredTotal = expired.rows.reduce((sum, row) => sum + Number(row.reserved_cost || 0), 0);
        if (expiredTotal > 0) {
          await client.query(
            'UPDATE project_ai_budgets SET reserved_usd = GREATEST(0, reserved_usd - $2), updated_at = NOW() WHERE project_id = $1',
            [String(projectId), expiredTotal]
          );
          await client.query(
            "UPDATE project_ai_budget_reservations SET status = 'released' WHERE id = ANY($1::bigint[])",
            [expired.rows.map(row => row.id)]
          );
        }

        const totals = await client.query(
          `SELECT COALESCE(SUM(estimated_cost), 0) AS spent_usd,
             COUNT(*) FILTER (WHERE cost_status = 'unknown')::int AS unresolved_count
           FROM ai_usage WHERE project_id = $1`,
          [String(projectId)]
        );
        if (Number(totals.rows[0]?.unresolved_count || 0) > 0) {
          throw createBudgetError(
            'AI_BUDGET_USAGE_UNRESOLVED',
            'AI project budget is blocked because one or more provider attempts have unknown cost.'
          );
        }

        const currentBudget = await client.query(
          'SELECT budget_usd, reserved_usd FROM project_ai_budgets WHERE project_id = $1 FOR UPDATE',
          [String(projectId)]
        );
        const spent = Number(totals.rows[0]?.spent_usd || 0);
        const reserved = Number(currentBudget.rows[0]?.reserved_usd || 0);
        const limit = Number(currentBudget.rows[0]?.budget_usd || 0);
        if (spent + reserved + reservedCost > limit + 0.0000000000005) {
          throw createBudgetError(
            'AI_BUDGET_EXCEEDED',
            'AI project budget limit would be exceeded; no provider request was sent.'
          );
        }

        await client.query(
          'UPDATE project_ai_budgets SET reserved_usd = reserved_usd + $2, updated_at = NOW() WHERE project_id = $1',
          [String(projectId), reservedCost]
        );
        await client.query(
          `INSERT INTO project_ai_budget_reservations
            (request_id, project_id, client_id, provider, model, reserved_cost, status, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'reserved', NOW() + ($7::int * INTERVAL '1 minute'))`,
          [requestId, String(projectId), project.rows[0].client_id, provider, model, reservedCost, RESERVATION_TTL_MINUTES]
        );
      }

      await client.query('COMMIT');
      return {
        requestId,
        projectId: String(projectId),
        clientId: project.rows[0].client_id,
        provider,
        model,
        stage: String(stage || 'unknown').slice(0, 80),
        pricing,
        reservedCost,
        inputTokens,
        maxOutputTokens,
        budgetEnabled
      };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }

  async function settle(reservation, { usage, outputText = '', outcome = 'success' } = {}) {
    if (!reservation) return null;
    const providerUsage = normalizeUsage(usage);
    const inputTokens = providerUsage?.inputTokens ?? reservation.inputTokens;
    const outputTokens = providerUsage?.outputTokens ?? estimateTokens(outputText);
    const costStatus = reservation.pricing
      ? (providerUsage ? 'actual' : 'estimated')
      : 'unknown';
    const cost = reservation.pricing
      ? calculateCostUsd({ inputTokens, outputTokens, pricing: reservation.pricing })
      : 0;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (reservation.budgetEnabled) {
        const budget = await client.query(
          'SELECT reserved_usd FROM project_ai_budgets WHERE project_id = $1 FOR UPDATE',
          [reservation.projectId]
        );
        const held = await client.query(
          "SELECT id, reserved_cost FROM project_ai_budget_reservations WHERE request_id = $1 AND status = 'reserved' FOR UPDATE",
          [reservation.requestId]
        );
        if (held.rowCount) {
          await client.query(
            'UPDATE project_ai_budgets SET reserved_usd = GREATEST(0, reserved_usd - $2), updated_at = NOW() WHERE project_id = $1',
            [reservation.projectId, held.rows[0].reserved_cost]
          );
          await client.query(
            "UPDATE project_ai_budget_reservations SET status = 'settled' WHERE id = $1",
            [held.rows[0].id]
          );
        } else if (!budget.rowCount) {
          throw createBudgetError('AI_USAGE_ACCOUNTING_FAILED', 'AI project budget disappeared before usage settlement.');
        }
      }

      await client.query(
        `INSERT INTO ai_usage
          (client_id, project_id, provider, model, input_tokens, output_tokens,
           estimated_cost, outcome, request_id, stage, cost_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (request_id) WHERE request_id IS NOT NULL DO NOTHING`,
        [
          reservation.clientId,
          reservation.projectId,
          reservation.provider,
          reservation.model,
          inputTokens,
          outputTokens,
          cost,
          outcome,
          reservation.requestId,
          reservation.stage,
          costStatus
        ]
      );
      await client.query('COMMIT');
      return { inputTokens, outputTokens, estimatedCostUsd: cost, costStatus };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      if (!error.code) error.code = 'AI_USAGE_ACCOUNTING_FAILED';
      throw error;
    } finally {
      client.release();
    }
  }

  async function recordFailure(reservation) {
    if (!reservation) return;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (reservation.budgetEnabled) {
        await client.query(
          'SELECT project_id FROM project_ai_budgets WHERE project_id = $1 FOR UPDATE',
          [reservation.projectId]
        );
        const held = await client.query(
          "SELECT id, reserved_cost FROM project_ai_budget_reservations WHERE request_id = $1 AND status = 'reserved' FOR UPDATE",
          [reservation.requestId]
        );
        if (held.rowCount) {
          await client.query(
            'UPDATE project_ai_budgets SET reserved_usd = GREATEST(0, reserved_usd - $2), updated_at = NOW() WHERE project_id = $1',
            [reservation.projectId, held.rows[0].reserved_cost]
          );
          await client.query(
            "UPDATE project_ai_budget_reservations SET status = 'released' WHERE id = $1",
            [held.rows[0].id]
          );
        }
      }
      await client.query(
        `INSERT INTO ai_usage
          (client_id, project_id, provider, model, input_tokens, output_tokens,
           estimated_cost, outcome, request_id, stage, cost_status)
         VALUES ($1, $2, $3, $4, $5, 0, 0, 'error', $6, $7, 'unknown')
         ON CONFLICT (request_id) WHERE request_id IS NOT NULL DO NOTHING`,
        [
          reservation.clientId,
          reservation.projectId,
          reservation.provider,
          reservation.model,
          reservation.inputTokens,
          reservation.requestId,
          reservation.stage
        ]
      );
      await client.query('COMMIT');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }

  return Object.freeze({ reserve, settle, recordFailure });
}

module.exports = {
  calculateCostUsd,
  createAiUsageBudgetService,
  estimateTokens,
  getModelPricing,
  normalizeUsage,
  parseModelPricing
};
