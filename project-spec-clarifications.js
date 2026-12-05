'use strict';

const { redactString, redactSensitiveData } = require('./lib/secret-redaction');

function validateInput({ projectId, expectedSpecVersion, questionIndex, question, answer, adminTelegramId }) {
  if (!Number.isSafeInteger(Number(projectId)) || Number(projectId) < 1) {
    throw new TypeError('معرف المشروع غير صالح.');
  }
  if (!Number.isSafeInteger(Number(expectedSpecVersion)) || Number(expectedSpecVersion) < 1) {
    throw new TypeError('إصدار المواصفات غير صالح.');
  }
  if (!Number.isSafeInteger(Number(questionIndex)) || Number(questionIndex) < 0) {
    throw new TypeError('رقم السؤال غير صالح.');
  }
  if (typeof question !== 'string' || !question.trim() || question.trim().length > 1000) {
    throw new TypeError('نص السؤال غير صالح.');
  }
  if (typeof answer !== 'string' || !answer.trim() || answer.trim().length > 4000) {
    throw new TypeError('الإجابة مطلوبة ويجب ألا تتجاوز 4000 حرف.');
  }
  if (adminTelegramId === undefined || adminTelegramId === null || !String(adminTelegramId).trim()) {
    throw new TypeError('معرف المشرف مطلوب.');
  }
}

async function saveProjectClarification({
  pool,
  projectId,
  expectedSpecVersion,
  questionIndex,
  question,
  answer,
  adminTelegramId
}) {
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('قاعدة البيانات غير متاحة.');
  }
  validateInput({ projectId, expectedSpecVersion, questionIndex, question, answer, adminTelegramId });
  const safeAnswer = redactString(answer.trim()).value;
  const safeQuestion = redactString(question.trim()).value;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const projectResult = await client.query(`
      SELECT p.id
      FROM client_projects p
      WHERE p.id = $1 AND p.status = 'spec_approved'
      FOR UPDATE
    `, [Number(projectId)]);
    if (!projectResult.rowCount) {
      throw new Error('المشروع غير موجود أو لم يعد في حالة مواصفات معتمدة.');
    }

    const specResult = await client.query(`
      SELECT id, version, spec
      FROM project_specs
      WHERE project_id = $1 AND status = 'approved'
      ORDER BY version DESC
      LIMIT 1
      FOR UPDATE
    `, [Number(projectId)]);
    const current = specResult.rows[0];
    if (!current || Number(current.version) !== Number(expectedSpecVersion)) {
      throw new Error('تغير إصدار المواصفات. أعد التحليل قبل حفظ الإجابة لتجنب الكتابة فوق تحديث أحدث.');
    }

    const spec = redactSensitiveData(current.spec).value;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new Error('المواصفات الحالية غير صالحة.');
    }

    const clarifications = Array.isArray(spec.clarifications) ? spec.clarifications.slice() : [];
    clarifications.push({
      question_index: Number(questionIndex),
      question: safeQuestion,
      answer: safeAnswer,
      answered_by_admin: String(adminTelegramId)
    });
    const nextSpec = { ...spec, clarifications };

    const versionResult = await client.query(`
      SELECT COALESCE(MAX(version), 0) + 1 AS next_version
      FROM project_specs
      WHERE project_id = $1
    `, [Number(projectId)]);
    const nextVersion = Number(versionResult.rows[0].next_version);

    const inserted = await client.query(`
      INSERT INTO project_specs (project_id, version, spec, status, approved_at)
      VALUES ($1, $2, $3::jsonb, 'approved', NOW())
      RETURNING id, project_id, version, status
    `, [Number(projectId), nextVersion, JSON.stringify(nextSpec)]);

    await client.query(`
      INSERT INTO client_conversations (project_id, role, content, metadata)
      VALUES ($1, 'admin', $2, $3::jsonb)
    `, [
      Number(projectId),
      safeAnswer,
      JSON.stringify({
        type: 'analyst_clarification',
        question_index: Number(questionIndex),
        source_spec_version: Number(expectedSpecVersion),
        resulting_spec_version: nextVersion
      })
    ]);

    await client.query(`
      INSERT INTO project_events (project_id, event_type, details)
      VALUES ($1, 'analyst_clarification_saved', $2::jsonb)
    `, [
      Number(projectId),
      JSON.stringify({
        question_index: Number(questionIndex),
        source_spec_version: Number(expectedSpecVersion),
        resulting_spec_version: nextVersion,
        answered_by_admin: String(adminTelegramId)
      })
    ]);

    await client.query('COMMIT');
    return { ...inserted.rows[0], spec: nextSpec, previousVersion: Number(expectedSpecVersion) };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    client.release();
  }
}


async function createClientClarificationRequest({
  pool, projectId, expectedSpecVersion, questionIndex, question, adminTelegramId
}) {
  if (!pool || typeof pool.connect !== 'function') throw new TypeError('قاعدة البيانات غير متاحة.');
  if (!Number.isSafeInteger(Number(projectId)) || Number(projectId) < 1) throw new TypeError('معرف المشروع غير صالح.');
  if (!Number.isSafeInteger(Number(expectedSpecVersion)) || Number(expectedSpecVersion) < 1) throw new TypeError('إصدار المواصفات غير صالح.');
  if (!Number.isSafeInteger(Number(questionIndex)) || Number(questionIndex) < 0) throw new TypeError('رقم السؤال غير صالح.');
  if (typeof question !== 'string' || !question.trim() || question.trim().length > 1000) throw new TypeError('نص السؤال غير صالح.');
  if (adminTelegramId === undefined || adminTelegramId === null || !String(adminTelegramId).trim()) throw new TypeError('معرف المشرف مطلوب.');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const clientLock = await client.query(`
      SELECT id FROM clients
      WHERE id = (SELECT client_id FROM client_projects WHERE id = $1)
      FOR UPDATE
    `, [Number(projectId)]);
    if (!clientLock.rowCount) throw new Error('العميل المرتبط بالمشروع غير موجود.');
    const project = await client.query(`
      SELECT p.id, p.client_id, c.telegram_user_id, s.version
      FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      JOIN LATERAL (
        SELECT version FROM project_specs
        WHERE project_id = p.id AND status = 'approved'
        ORDER BY version DESC LIMIT 1
      ) s ON TRUE
      WHERE p.id = $1 AND p.status = 'spec_approved'
      FOR UPDATE OF p
    `, [Number(projectId)]);
    if (!project.rowCount || Number(project.rows[0].version) !== Number(expectedSpecVersion)) {
      throw new Error('تغير إصدار المواصفات أو لم يعد المشروع معتمداً. أعد التحليل.');
    }
    const pending = await client.query(`
      SELECT m.id, m.project_id, m.metadata
      FROM client_conversations m
      JOIN client_projects p ON p.id = m.project_id
      WHERE p.client_id = $1
        AND m.metadata->>'type' = 'analyst_clarification_request'
        AND m.metadata->>'status' = 'pending'
      ORDER BY m.created_at DESC
      FOR UPDATE OF m
    `, [Number(project.rows[0].client_id)]);
    for (const pendingRow of pending.rows) {
      const pendingMetadata = typeof pendingRow.metadata === 'string'
        ? JSON.parse(pendingRow.metadata) : pendingRow.metadata;
      if (Number(pendingRow.project_id) !== Number(projectId)) {
        throw new Error('يوجد سؤال توضيحي آخر ينتظر إجابة العميل في مشروع مختلف. يجب إكماله أولاً.');
      }
      if (Number(pendingMetadata.spec_version) === Number(expectedSpecVersion)) {
        throw new Error('يوجد سؤال توضيحي ينتظر إجابة العميل بالفعل.');
      }
      await client.query(`
        UPDATE client_conversations
        SET metadata = metadata || '{"status":"stale"}'::jsonb
        WHERE id = $1
      `, [pendingRow.id]);
    }
    const safeQuestion = redactString(question.trim()).value;
    const inserted = await client.query(`
      INSERT INTO client_conversations (project_id, role, content, metadata)
      VALUES ($1, 'assistant', $2, $3::jsonb)
      RETURNING id
    `, [Number(projectId), safeQuestion, JSON.stringify({
      type: 'analyst_clarification_request',
      status: 'pending',
      question_index: Number(questionIndex),
      spec_version: Number(expectedSpecVersion),
      requested_by_admin: String(adminTelegramId)
    })]);
    await client.query('COMMIT');
    return {
      requestId: inserted.rows[0].id,
      projectId: Number(projectId),
      telegramUserId: String(project.rows[0].telegram_user_id),
      specVersion: Number(expectedSpecVersion),
      question: safeQuestion
    };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    client.release();
  }
}

async function markClientClarificationDeliveryFailed({ pool, requestId, reason }) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('قاعدة البيانات غير متاحة.');
  const safeReason = redactString(String(reason || 'Telegram delivery failed')).value;
  await pool.query(`
    UPDATE client_conversations
    SET metadata = jsonb_set(
      jsonb_set(metadata, '{status}', '"delivery_failed"'::jsonb),
      '{delivery_error}', to_jsonb(LEFT($2::text, 500))
    )
    WHERE id = $1
      AND metadata->>'type' = 'analyst_clarification_request'
      AND metadata->>'status' = 'pending'
  `, [requestId, safeReason]);
}

async function answerClientClarification({ pool, telegramUserId, answer, telegramUpdateId }) {
  if (!pool || typeof pool.connect !== 'function') throw new TypeError('قاعدة البيانات غير متاحة.');
  const cleanAnswer = typeof answer === 'string' ? redactString(answer.trim()).value : '';
  if (!cleanAnswer || cleanAnswer.length > 4000) throw new TypeError('الإجابة مطلوبة ويجب ألا تتجاوز 4000 حرف.');
  if (telegramUserId === undefined || telegramUserId === null || !String(telegramUserId).trim()) {
    throw new TypeError('معرف العميل مطلوب.');
  }

  if (telegramUpdateId === undefined || telegramUpdateId === null || telegramUpdateId === '' || !Number.isSafeInteger(Number(telegramUpdateId)) || Number(telegramUpdateId) < 0) {
    throw new TypeError('معرف رسالة Telegram غير صالح.');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const clientLock = await client.query(`
      SELECT id FROM clients WHERE telegram_user_id = $1 FOR UPDATE
    `, [String(telegramUserId)]);
    if (!clientLock.rowCount) throw new Error('حساب العميل غير موجود.');

    // Telegram may redeliver the same update concurrently. The client row lock
    // serializes those deliveries; return the committed result instead of
    // attempting to create a second spec version.
    const duplicate = await client.query(`
      SELECT p.id AS project_id,
        (m.metadata->>'source_spec_version')::integer AS source_spec_version,
        (m.metadata->>'resulting_spec_version')::integer AS resulting_spec_version
      FROM client_conversations m
      JOIN client_projects p ON p.id = m.project_id
      JOIN clients c ON c.id = p.client_id
      WHERE c.telegram_user_id = $1
        AND m.role = 'client'
        AND m.metadata->>'type' = 'analyst_clarification_answer'
        AND m.metadata->>'telegram_update_id' = $2
      ORDER BY m.id
      LIMIT 1
      FOR UPDATE OF m
    `, [String(telegramUserId), String(telegramUpdateId)]);
    if (duplicate.rowCount) {
      const prior = duplicate.rows[0];
      const priorJob = await client.query(`
        SELECT id, status
        FROM project_ai_jobs
        WHERE project_id = $1
          AND spec_version = $2
          AND job_type = 'analysis'
        LIMIT 1
      `, [prior.project_id, prior.resulting_spec_version]);
      if (!priorJob.rowCount) {
        throw new Error('تم حفظ الإجابة سابقاً لكن مهمة إعادة التحليل غير موجودة.');
      }
      await client.query('COMMIT');
      return {
        projectId: Number(prior.project_id),
        previousVersion: Number(prior.source_spec_version),
        version: Number(prior.resulting_spec_version),
        aiJobId: Number(priorJob.rows[0].id),
        aiJobStatus: priorJob.rows[0].status,
        duplicate: true
      };
    }

    const owned = await client.query(`
      SELECT p.id, s.version, s.spec,
             m.id AS request_id, m.content AS request_question, m.metadata AS request_metadata
      FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      JOIN LATERAL (
        SELECT version, spec FROM project_specs
        WHERE project_id = p.id AND status = 'approved'
        ORDER BY version DESC LIMIT 1
      ) s ON TRUE
      JOIN LATERAL (
        SELECT id, content, metadata, created_at
        FROM client_conversations
        WHERE project_id = p.id
          AND metadata->>'type' = 'analyst_clarification_request'
          AND metadata->>'status' = 'pending'
        ORDER BY created_at DESC LIMIT 1
      ) m ON TRUE
      WHERE c.telegram_user_id = $1 AND p.status = 'spec_approved'
      ORDER BY m.created_at DESC
      LIMIT 1
      FOR UPDATE OF p
    `, [String(telegramUserId)]);
    if (!owned.rowCount) throw new Error('لا يوجد مشروع معتمد ينتظر إجابة توضيحية لهذا العميل.');
    const project = owned.rows[0];

    const requestResult = await client.query(`
      SELECT id, content, metadata
      FROM client_conversations
      WHERE id = $1 AND project_id = $2
        AND metadata->>'type' = 'analyst_clarification_request'
        AND metadata->>'status' = 'pending'
      FOR UPDATE
    `, [project.request_id, project.id]);
    if (!requestResult.rowCount) throw new Error('لا يوجد سؤال توضيحي نشط لهذا العميل.');
    const request = requestResult.rows[0];
    const metadata = typeof request.metadata === 'string' ? JSON.parse(request.metadata) : request.metadata;
    if (Number(metadata.spec_version) !== Number(project.version)) {
      throw new Error('انتهت صلاحية السؤال لأن إصدار المواصفات تغير. اطلب من الإدارة إعادة التحليل.');
    }

    const versionResult = await client.query(`
      SELECT COALESCE(MAX(version), 0) + 1 AS next_version
      FROM project_specs WHERE project_id = $1
    `, [project.id]);
    const nextVersion = Number(versionResult.rows[0].next_version);
    const spec = redactSensitiveData(project.spec).value;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('المواصفات الحالية غير صالحة.');
    const clarifications = Array.isArray(spec.clarifications) ? spec.clarifications.slice() : [];
    clarifications.push({
      question_index: Number(metadata.question_index),
      question: request.content,
      answer: cleanAnswer,
      answered_by_client: String(telegramUserId)
    });
    const nextSpec = { ...spec, clarifications };

    await client.query(`
      UPDATE client_conversations
      SET metadata = metadata || $2::jsonb
      WHERE id = $1
    `, [request.id, JSON.stringify({
      status: 'answered',
      answer: cleanAnswer,
      answered_at: new Date().toISOString(),
      resulting_spec_version: nextVersion
    })]);
    await client.query(`
      INSERT INTO client_conversations (project_id, role, content, metadata)
      VALUES ($1, 'client', $2, $3::jsonb)
    `, [project.id, cleanAnswer, JSON.stringify({
      type: 'analyst_clarification_answer',
      request_id: request.id,
      telegram_update_id: String(telegramUpdateId),
      source_spec_version: Number(project.version),
      resulting_spec_version: nextVersion
    })]);
    await client.query(`
      INSERT INTO project_specs (project_id, version, spec, status, approved_at)
      VALUES ($1, $2, $3::jsonb, 'approved', NOW())
    `, [project.id, nextVersion, JSON.stringify(nextSpec)]);
    const queuedAnalysis = await client.query(`
      INSERT INTO project_ai_jobs
        (project_id, spec_version, job_type, status, requested_by_admin)
      VALUES ($1, $2, 'analysis', 'queued', $3)
      ON CONFLICT (project_id, spec_version, job_type)
      DO UPDATE SET
        status = CASE WHEN project_ai_jobs.status = 'failed' THEN 'queued' ELSE project_ai_jobs.status END,
        error = CASE WHEN project_ai_jobs.status = 'failed' THEN NULL ELSE project_ai_jobs.error END,
        started_at = CASE WHEN project_ai_jobs.status = 'failed' THEN NULL ELSE project_ai_jobs.started_at END,
        completed_at = CASE WHEN project_ai_jobs.status = 'failed' THEN NULL ELSE project_ai_jobs.completed_at END,
        updated_at = NOW()
      RETURNING id, status
    `, [project.id, nextVersion, String(metadata.requested_by_admin || 'system')]);
    if (!queuedAnalysis.rows[0]) throw new Error('تعذر إنشاء مهمة إعادة التحليل الدائمة.');
    await client.query(`
      INSERT INTO project_events (project_id, event_type, details)
      VALUES ($1, 'client_analyst_clarification_answered', $2::jsonb)
    `, [project.id, JSON.stringify({
      request_id: request.id,
      question_index: Number(metadata.question_index),
      source_spec_version: Number(project.version),
      resulting_spec_version: nextVersion
    })]);
    await client.query(`
      UPDATE client_projects SET updated_at = NOW() WHERE id = $1
    `, [project.id]);
    await client.query('COMMIT');
    return {
      projectId: Number(project.id),
      previousVersion: Number(project.version),
      version: nextVersion,
      aiJobId: Number(queuedAnalysis.rows[0].id),
      aiJobStatus: queuedAnalysis.rows[0].status
    };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    client.release();
  }
}


async function getPendingClientClarification({ pool, telegramUserId }) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('قاعدة البيانات غير متاحة.');
  if (telegramUserId === undefined || telegramUserId === null || !String(telegramUserId).trim()) {
    throw new TypeError('معرف العميل مطلوب.');
  }
  const result = await pool.query(`
    SELECT p.id AS project_id, s.version AS current_spec_version,
           m.id AS request_id, m.content AS question, m.metadata
    FROM client_projects p
    JOIN clients c ON c.id = p.client_id
    JOIN LATERAL (
      SELECT version FROM project_specs
      WHERE project_id = p.id AND status = 'approved'
      ORDER BY version DESC LIMIT 1
    ) s ON TRUE
    JOIN LATERAL (
      SELECT id, content, metadata, created_at
      FROM client_conversations
      WHERE project_id = p.id
        AND metadata->>'type' = 'analyst_clarification_request'
        AND metadata->>'status' = 'pending'
      ORDER BY created_at DESC LIMIT 1
    ) m ON TRUE
    WHERE c.telegram_user_id = $1 AND p.status = 'spec_approved'
    ORDER BY m.created_at DESC LIMIT 1
  `, [String(telegramUserId)]);
  if (!result.rowCount) return null;
  const row = result.rows[0];
  const metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
  const isCurrent = Number(metadata.spec_version) === Number(row.current_spec_version);
  if (!isCurrent) {
    await pool.query(`
      UPDATE client_conversations
      SET metadata = metadata || '{"status":"stale"}'::jsonb
      WHERE id = $1 AND project_id = $2
        AND metadata->>'type' = 'analyst_clarification_request'
        AND metadata->>'status' = 'pending'
    `, [row.request_id, row.project_id]);
  }
  return {
    projectId: Number(row.project_id),
    requestId: Number(row.request_id),
    question: row.question,
    specVersion: Number(metadata.spec_version),
    currentSpecVersion: Number(row.current_spec_version),
    isCurrent
  };
}


async function cancelClientClarification({ pool, telegramUserId }) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('قاعدة البيانات غير متاحة.');
  if (telegramUserId === undefined || telegramUserId === null || !String(telegramUserId).trim()) {
    throw new TypeError('معرف العميل مطلوب.');
  }
  const result = await pool.query(`
    WITH cancelled AS (
      UPDATE client_conversations m
      SET metadata = metadata || '{"status":"cancelled"}'::jsonb
      FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      WHERE m.project_id = p.id
        AND c.telegram_user_id = $1
        AND m.metadata->>'type' = 'analyst_clarification_request'
        AND m.metadata->>'status' = 'pending'
      RETURNING m.project_id, m.id
    )
    INSERT INTO project_events (project_id, event_type, details)
    SELECT project_id, 'client_analyst_clarification_cancelled',
           jsonb_build_object('request_id', id, 'telegram_user_id', $1)
    FROM cancelled
    RETURNING project_id
  `, [String(telegramUserId)]);
  return { cancelled: result.rowCount > 0, projectId: result.rowCount ? Number(result.rows[0].project_id) : null };
}


async function hasProcessedClientClarificationUpdate({ pool, telegramUserId, telegramUpdateId }) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('قاعدة البيانات غير متاحة.');
  if (telegramUserId === undefined || telegramUserId === null || !String(telegramUserId).trim()) {
    throw new TypeError('معرف العميل مطلوب.');
  }
  if (!Number.isSafeInteger(Number(telegramUpdateId)) || Number(telegramUpdateId) < 0) return false;
  const result = await pool.query(`
    SELECT 1
    FROM client_conversations m
    JOIN client_projects p ON p.id = m.project_id
    JOIN clients c ON c.id = p.client_id
    WHERE c.telegram_user_id = $1
      AND m.role = 'client'
      AND m.metadata->>'type' = 'analyst_clarification_answer'
      AND m.metadata->>'telegram_update_id' = $2
    LIMIT 1
  `, [String(telegramUserId), String(telegramUpdateId)]);
  return result.rowCount > 0;
}

module.exports = { saveProjectClarification, createClientClarificationRequest, markClientClarificationDeliveryFailed, getPendingClientClarification, cancelClientClarification, hasProcessedClientClarificationUpdate, answerClientClarification };
