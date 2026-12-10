const { pool, encryptSecret, decryptSecret } = require('./db');
const projectAiJobs = require('./project-ai-jobs');
const projectApprovals = require('./project-approvals');
const projectRelease = require('./project-release');
const projectCustomerEstimates = require('./project-customer-estimates');
const { redactSensitiveData, redactString } = require('./lib/secret-redaction');
const { createOrchestrationSpecFingerprint } = require('./approved-orchestration-plan');

async function initProjectDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS clients (
      id BIGSERIAL PRIMARY KEY,
      telegram_user_id BIGINT NOT NULL UNIQUE,
      telegram_username TEXT,
      first_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS client_projects (
      id BIGSERIAL PRIMARY KEY,
      client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      business_type TEXT,
      status TEXT NOT NULL DEFAULT 'collecting_requirements',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Upgrade pre-existing minimal application tables in place. CREATE TABLE IF NOT EXISTS
  // does not add columns when an older table already exists.
  await pool.query(`
    ALTER TABLE clients
      ADD COLUMN IF NOT EXISTS telegram_username TEXT,
      ADD COLUMN IF NOT EXISTS first_name TEXT,
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  `);

  await pool.query(`
    ALTER TABLE client_projects
      ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS business_type TEXT,
      ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'collecting_requirements',
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS client_conversations (
      id BIGSERIAL PRIMARY KEY,
      project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('client', 'assistant', 'admin', 'system')),
      content TEXT NOT NULL,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS client_conversations_telegram_update_dedupe_idx
      ON client_conversations (
        project_id,
        role,
        (metadata->>'telegram_update_id'),
        content
      )
      WHERE metadata ? 'telegram_update_id'
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS project_specs (
      id BIGSERIAL PRIMARY KEY,
      project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      spec JSONB NOT NULL DEFAULT '{}'::jsonb,
      status TEXT NOT NULL DEFAULT 'draft',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      approved_at TIMESTAMPTZ,
      UNIQUE (project_id, version)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS project_events (
      id BIGSERIAL PRIMARY KEY,
      project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS client_intake_sessions (
      telegram_user_id BIGINT PRIMARY KEY,
      project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
      step TEXT NOT NULL,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS client_projects_client_idx
    ON client_projects(client_id, created_at DESC)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS client_conversations_project_idx
    ON client_conversations(project_id, created_at)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS project_events_project_idx
    ON project_events(project_id, created_at DESC)
  `);


  await pool.query(`
    CREATE TABLE IF NOT EXISTS project_secrets (
      id BIGSERIAL PRIMARY KEY,
      project_id BIGINT NOT NULL REFERENCES client_projects(id) ON DELETE CASCADE,
      env_name TEXT NOT NULL,
      secret_ciphertext TEXT NOT NULL,
      secret_iv TEXT NOT NULL,
      secret_auth_tag TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (project_id, env_name),
      CHECK (env_name ~ '^[A-Z][A-Z0-9_]*$')
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS project_secrets_project_idx
    ON project_secrets(project_id)
  `);

  await projectAiJobs.initProjectAiJobsDatabase();
  await projectApprovals.initProjectApprovalsDatabase();
  await projectRelease.initProjectReleaseDatabase();
  await projectCustomerEstimates.initProjectCustomerEstimatesDatabase();

  console.log('BOSS project database tables ready');
}

async function createClientProject({
  telegramUserId,
  telegramUsername = null,
  firstName = null,
  name,
  businessType = null
}) {
  const cleanName = redactString(String(name || '').trim()).value;
  const cleanTelegramUsername = telegramUsername == null
    ? null
    : redactString(String(telegramUsername)).value;
  const cleanFirstName = firstName == null
    ? null
    : redactString(String(firstName)).value;
  if (!telegramUserId || !cleanName) {
    throw new Error('رقم العميل واسم المشروع مطلوبان');
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const savedClient = await client.query(`
      INSERT INTO clients
        (telegram_user_id, telegram_username, first_name)
      VALUES ($1, $2, $3)
      ON CONFLICT (telegram_user_id)
      DO UPDATE SET
        telegram_username = COALESCE(EXCLUDED.telegram_username, clients.telegram_username),
        first_name = COALESCE(EXCLUDED.first_name, clients.first_name)
      RETURNING id
    `, [String(telegramUserId), cleanTelegramUsername, cleanFirstName]);

    const project = await client.query(`
      INSERT INTO client_projects (client_id, name, business_type)
      VALUES ($1, $2, $3)
      RETURNING *
    `, [savedClient.rows[0].id, cleanName, businessType]);

    await client.query('COMMIT');
    return project.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}


async function createClientProjectWithSession({
  telegramUserId,
  telegramUsername = null,
  firstName = null,
  name
}) {
  const cleanName = redactString(String(name || '').trim()).value;
  const cleanTelegramUsername = telegramUsername == null
    ? null
    : redactString(String(telegramUsername)).value;
  const cleanFirstName = firstName == null
    ? null
    : redactString(String(firstName)).value;
  if (!telegramUserId || !cleanName) {
    throw new Error('رقم العميل واسم المشروع مطلوبان');
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    await client.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))',
      [String(telegramUserId)]
    );

    const existing = await client.query(`
      SELECT s.project_id, s.step, s.data
      FROM client_intake_sessions s
      JOIN client_projects p ON p.id = s.project_id
      JOIN clients c ON c.id = p.client_id
      WHERE s.telegram_user_id = $1
        AND c.telegram_user_id = $1
        AND p.status = 'collecting_requirements'
      FOR UPDATE OF s
    `, [String(telegramUserId)]);

    if (existing.rowCount) {
      await client.query('COMMIT');
      return {
        created: false,
        session: existing.rows[0]
      };
    }

    // Never reuse a stale or mismatched session that is not owned by this Telegram user.
    await client.query(`
      DELETE FROM client_intake_sessions s
      WHERE s.telegram_user_id = $1
        AND NOT EXISTS (
          SELECT 1
          FROM client_projects p
          JOIN clients c ON c.id = p.client_id
          WHERE p.id = s.project_id
            AND c.telegram_user_id = $1
            AND p.status = 'collecting_requirements'
        )
    `, [String(telegramUserId)]);

    const savedClient = await client.query(`
      INSERT INTO clients
        (telegram_user_id, telegram_username, first_name)
      VALUES ($1, $2, $3)
      ON CONFLICT (telegram_user_id)
      DO UPDATE SET
        telegram_username = COALESCE(EXCLUDED.telegram_username, clients.telegram_username),
        first_name = COALESCE(EXCLUDED.first_name, clients.first_name)
      RETURNING id
    `, [String(telegramUserId), cleanTelegramUsername, cleanFirstName]);

    const project = await client.query(`
      INSERT INTO client_projects (client_id, name)
      VALUES ($1, $2)
      RETURNING id
    `, [savedClient.rows[0].id, cleanName]);

    const data = {
      projectName: cleanName,
      platform: 'telegram'
    };

    const session = await client.query(`
      INSERT INTO client_intake_sessions
        (telegram_user_id, project_id, step, data)
      VALUES ($1, $2, 'business_type', $3::jsonb)
      RETURNING project_id, step, data
    `, [
      String(telegramUserId),
      project.rows[0].id,
      JSON.stringify(data)
    ]);

    await client.query(`
      INSERT INTO client_conversations
        (project_id, role, content, metadata)
      VALUES ($1, 'client', $2, '{}'::jsonb)
    `, [project.rows[0].id, cleanName]);

    await client.query('COMMIT');

    return {
      created: true,
      session: session.rows[0]
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function addConversationMessage({
  telegramUserId,
  projectId,
  role,
  content,
  metadata = {}
}) {
  const safeContent = redactString(String(content || '')).value;
  const safeMetadata = redactSensitiveData(metadata).value;
  const result = await pool.query(`
    INSERT INTO client_conversations
      (project_id, role, content, metadata)
    SELECT p.id, $3, $4, $5::jsonb
    FROM client_projects p
    JOIN clients c ON c.id = p.client_id
    WHERE p.id = $1 AND c.telegram_user_id = $2
    ON CONFLICT (project_id, role, (metadata->>'telegram_update_id'), content)
      WHERE (metadata ? 'telegram_update_id')
    DO NOTHING
    RETURNING *
  `, [
    projectId,
    String(telegramUserId),
    role,
    safeContent,
    JSON.stringify(safeMetadata)
  ]);

  if (result.rowCount) return result.rows[0];

  if (safeMetadata.telegram_update_id !== undefined && safeMetadata.telegram_update_id !== null) {
    const duplicate = await pool.query(`
      SELECT m.*
      FROM client_conversations m
      JOIN client_projects p ON p.id = m.project_id
      JOIN clients c ON c.id = p.client_id
      WHERE m.project_id = $1
        AND c.telegram_user_id = $2
        AND m.role = $3
        AND m.content = $4
        AND m.metadata->>'telegram_update_id' = $5
      ORDER BY m.id ASC
      LIMIT 1
    `, [
      projectId,
      String(telegramUserId),
      role,
      safeContent,
      String(safeMetadata.telegram_update_id)
    ]);

    if (duplicate.rowCount) return duplicate.rows[0];
  }

  throw new Error('المشروع غير موجود أو لا يخص هذا العميل');
}

async function updateProjectName({ telegramUserId, projectId, name }) {
  const cleanName = redactString(String(name || '').trim()).value;
  if (!cleanName || cleanName.length > 100) {
    throw new Error('اسم المشروع مطلوب ويجب ألا يتجاوز 100 حرف');
  }

  const result = await pool.query(`
    UPDATE client_projects p
    SET name = $3, updated_at = NOW()
    FROM clients c
    WHERE p.client_id = c.id
      AND p.id = $1
      AND c.telegram_user_id = $2
      AND p.status = 'collecting_requirements'
    RETURNING p.*
  `, [projectId, String(telegramUserId), cleanName]);

  if (!result.rowCount) {
    throw new Error('المشروع غير موجود أو لم يعد قابلاً للتعديل');
  }

  return result.rows[0];
}

async function setProjectBusinessType({ telegramUserId, projectId, businessType }) {
  const result = await pool.query(`
    UPDATE client_projects p
    SET business_type = $3, updated_at = NOW()
    FROM clients c
    WHERE p.client_id = c.id
      AND p.id = $1
      AND c.telegram_user_id = $2
      AND p.status = 'collecting_requirements'
    RETURNING p.*
  `, [projectId, String(telegramUserId), businessType]);

  if (!result.rowCount) {
    throw new Error('المشروع غير موجود أو لا يخص هذا العميل');
  }

  return result.rows[0];
}

async function updateClientProjectStatus({ telegramUserId, projectId, status }) {
  // Customer-facing status changes are deliberately narrow: a customer may
  // cancel only an active intake. Approval and completion are controlled by
  // their dedicated, authorized workflows.
  if (status !== 'cancelled') {
    throw new Error('حالة المشروع المطلوبة غير مسموح بها من مسار العميل');
  }

  const result = await pool.query(`
    UPDATE client_projects p
    SET status = $3, updated_at = NOW()
    FROM clients c
    WHERE p.client_id = c.id
      AND p.id = $1
      AND c.telegram_user_id = $2
      AND p.status = 'collecting_requirements'
      AND $3 = 'cancelled'
    RETURNING p.*
  `, [projectId, String(telegramUserId), status]);

  if (!result.rowCount) {
    throw new Error('المشروع غير موجود أو لا يخص هذا العميل أو لم يعد قيد استقبال المتطلبات');
  }

  return result.rows[0];
}

async function getClientProjects(telegramUserId) {
  const result = await pool.query(`
    SELECT p.*
    FROM client_projects p
    JOIN clients c ON c.id = p.client_id
    WHERE c.telegram_user_id = $1
    ORDER BY p.created_at DESC
  `, [String(telegramUserId)]);

  return result.rows;
}

async function getProjectConversation(telegramUserId, projectId) {
  const result = await pool.query(`
    SELECT m.*
    FROM client_conversations m
    JOIN client_projects p ON p.id = m.project_id
    JOIN clients c ON c.id = p.client_id
    WHERE c.telegram_user_id = $1 AND p.id = $2
    ORDER BY m.created_at ASC
  `, [String(telegramUserId), projectId]);

  return result.rows;
}

async function saveProjectSpec({
  telegramUserId,
  projectId,
  spec,
  status = 'draft'
}) {
  const safeSpec = redactSensitiveData(spec).value;
  // This API is for saving an unapproved draft only. Approval must go through
  // approveProjectSpec so its transaction, event, and project-state updates run.
  if (status !== 'draft') {
    throw new Error('حفظ المواصفات عبر هذا المسار يسمح بحالة draft فقط؛ استخدم مسار الاعتماد المخصص');
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const owned = await client.query(`
      SELECT p.id
      FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      WHERE p.id = $1 AND c.telegram_user_id = $2
      FOR UPDATE OF p
    `, [projectId, String(telegramUserId)]);

    if (!owned.rowCount) {
      throw new Error('المشروع غير موجود أو لا يخص هذا العميل');
    }

    const result = await client.query(`
      INSERT INTO project_specs (project_id, version, spec, status)
      VALUES (
        $1,
        COALESCE((SELECT MAX(version) FROM project_specs WHERE project_id = $1), 0) + 1,
        $2::jsonb,
        $3
      )
      RETURNING *
    `, [projectId, JSON.stringify(safeSpec), status]);

    await client.query('COMMIT');
    return result.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function logProjectEvent({
  telegramUserId,
  projectId,
  eventType,
  details = {}
}) {
  const safeDetails = redactSensitiveData(details).value;
  const result = await pool.query(`
    INSERT INTO project_events (project_id, event_type, details)
    SELECT p.id, $3, $4::jsonb
    FROM client_projects p
    JOIN clients c ON c.id = p.client_id
    WHERE p.id = $1 AND c.telegram_user_id = $2
    RETURNING *
  `, [
    projectId,
    String(telegramUserId),
    eventType,
    JSON.stringify(safeDetails)
  ]);

  if (!result.rowCount) {
    throw new Error('المشروع غير موجود أو لا يخص هذا العميل');
  }

  return result.rows[0];
}

async function getIntakeSession(telegramUserId) {
  const userId = String(telegramUserId);

  const result = await pool.query(`
    SELECT s.project_id, s.step, s.data, s.updated_at
    FROM client_intake_sessions s
    JOIN client_projects p ON p.id = s.project_id
    JOIN clients c ON c.id = p.client_id
    WHERE s.telegram_user_id = $1
      AND c.telegram_user_id = $1
      AND p.status = 'collecting_requirements'
  `, [userId]);

  if (result.rows[0]) return result.rows[0];

  await pool.query(`
    DELETE FROM client_intake_sessions s
    WHERE s.telegram_user_id = $1
      AND NOT EXISTS (
        SELECT 1
        FROM client_projects p
        JOIN clients c ON c.id = p.client_id
        WHERE p.id = s.project_id
          AND c.telegram_user_id = $1
          AND p.status = 'collecting_requirements'
      )
  `, [userId]);

  return null;
}

async function saveIntakeSession({
  telegramUserId,
  projectId,
  step,
  data = {}
}) {
  if (!telegramUserId || !projectId || !step) {
    throw new Error('بيانات جلسة العميل غير مكتملة');
  }

  const safeData = redactSensitiveData(data).value;
  const result = await pool.query(`
    INSERT INTO client_intake_sessions
      (telegram_user_id, project_id, step, data)
    SELECT $1, $2, $3, $4::jsonb
    WHERE EXISTS (
      SELECT 1
      FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      WHERE p.id = $2
        AND c.telegram_user_id = $1
        AND p.status = 'collecting_requirements'
    )
    ON CONFLICT (telegram_user_id)
    DO UPDATE SET
      step = EXCLUDED.step,
      data = EXCLUDED.data,
      updated_at = NOW()
    WHERE client_intake_sessions.project_id = EXCLUDED.project_id
    RETURNING *
  `, [
    String(telegramUserId),
    projectId,
    step,
    JSON.stringify(safeData)
  ]);

  if (!result.rowCount) {
    throw new Error('المشروع غير متاح للتعديل أو لا يخص هذا العميل');
  }

  return result.rows[0];
}

async function deleteIntakeSession(telegramUserId) {
  await pool.query(
    'DELETE FROM client_intake_sessions WHERE telegram_user_id = $1',
    [String(telegramUserId)]
  );
}

function validateCustomerApprovedOrchestrationSpec(spec, reviewedData) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) ||
      !spec.orchestrationAnalysis || typeof spec.orchestrationAnalysis !== 'object' ||
      Array.isArray(spec.orchestrationAnalysis)) {
    throw new Error('لا يمكن اعتماد المواصفات دون تحليل العقل المركزي.');
  }

  const plan = spec.orchestrationPlan;
  const fingerprint = createOrchestrationSpecFingerprint(spec);
  const reviewedFingerprint = createOrchestrationSpecFingerprint(reviewedData);
  const validPlan = plan && typeof plan === 'object' && !Array.isArray(plan) &&
    plan.mode === 'dry_run' &&
    ['existing_custom_project_pipeline', 'ready_product_capabilities'].includes(plan.route) &&
    plan.approvalState === 'customer_approved' &&
    plan.requiresCustomerApproval === false &&
    plan.dispatchAllowed === false &&
    Array.isArray(plan.sideEffects) && plan.sideEffects.length === 0 &&
    Array.isArray(plan.missingRequirements) && plan.missingRequirements.length === 0 &&
    typeof plan.sourceFingerprint === 'string' &&
    /^[a-f0-9]{64}$/.test(plan.sourceFingerprint) &&
    plan.sourceFingerprint === fingerprint;

  if (!validPlan || !fingerprint || reviewedFingerprint !== fingerprint) {
    throw new Error('خطة العقل المركزي لا تطابق المواصفات التي راجعها العميل أو لا تحقق شروط الاعتماد الآمن.');
  }

  return { fingerprint, route: plan.route };
}

async function approveProjectSpec({
  telegramUserId,
  projectId,
  spec
}) {
  const safeSpec = redactSensitiveData(spec).value;
  if (!telegramUserId || !/^\d+$/.test(String(projectId || ''))) {
    throw new Error('بيانات العميل أو المشروع غير صحيحة.');
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const owned = await client.query(`
      SELECT p.id, p.status
      FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      WHERE p.id = $1 AND c.telegram_user_id = $2
      FOR UPDATE OF p
    `, [projectId, String(telegramUserId)]);

    if (!owned.rowCount) {
      throw new Error('المشروع غير موجود أو لا يخص هذا العميل');
    }
    if (owned.rows[0].status !== 'collecting_requirements') {
      throw new Error('لم يعد المشروع في مرحلة جمع المتطلبات ولا يمكن اعتماد المواصفات مرة أخرى.');
    }

    const review = await client.query(`
      SELECT step, data
      FROM client_intake_sessions
      WHERE telegram_user_id = $1 AND project_id = $2
      FOR UPDATE
    `, [String(telegramUserId), projectId]);

    if (!review.rowCount || review.rows[0].step !== 'review') {
      throw new Error('موافقة العميل تتطلب جلسة مراجعة نشطة لهذا المشروع.');
    }

    const approvalBinding = validateCustomerApprovedOrchestrationSpec(
      safeSpec,
      review.rows[0].data
    );

    const versionResult = await client.query(`
      SELECT COALESCE(MAX(version), 0) + 1 AS version
      FROM project_specs
      WHERE project_id = $1
    `, [projectId]);

    const version = Number(versionResult.rows[0].version);

    const saved = await client.query(`
      INSERT INTO project_specs
        (project_id, version, spec, status, approved_at)
      VALUES ($1, $2, $3::jsonb, 'approved', NOW())
      RETURNING *
    `, [projectId, version, JSON.stringify(safeSpec)]);

    await client.query(`
      UPDATE client_projects
      SET status = 'spec_approved', updated_at = NOW()
      WHERE id = $1 AND status = 'collecting_requirements'
    `, [projectId]);

    const notificationAdminTelegramId = process.env.TELEGRAM_ADMIN_ID;
    const analystJob = await projectAiJobs.enqueueApprovedProjectAnalysisJob({
      transactionClient: client,
      projectId,
      specVersion: version,
      notificationAdminTelegramId
    });

    await client.query(`
      INSERT INTO project_events (project_id, event_type, details)
      VALUES ($1, 'spec_approved', $2::jsonb)
    `, [projectId, JSON.stringify({
      version,
      orchestrationPlanFingerprint: approvalBinding.fingerprint,
      orchestrationRoute: approvalBinding.route,
      approvalSource: 'customer',
      analystJobId: String(analystJob.id)
    })]);

    await client.query(`
      DELETE FROM client_intake_sessions
      WHERE telegram_user_id = $1 AND project_id = $2
    `, [String(telegramUserId), projectId]);

    await client.query('COMMIT');
    return { ...saved.rows[0], analystJob };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}



function validateProjectSecretInput({ telegramUserId, projectId, envName, value }) {
  if (!telegramUserId || !/^\d+$/.test(String(projectId || ''))) {
    throw new Error('بيانات العميل أو المشروع غير صحيحة.');
  }
  if (typeof envName !== 'string' || !/^[A-Z][A-Z0-9_]{0,99}$/.test(envName)) {
    throw new Error('اسم متغير البيئة غير صالح.');
  }
  if (typeof value !== 'string' || !value.length || value.length > 10000) {
    throw new Error('قيمة السر فارغة أو تتجاوز الحد المسموح.');
  }
}

async function setProjectSecret({ telegramUserId, projectId, envName, value }) {
  validateProjectSecretInput({ telegramUserId, projectId, envName, value });

  const encrypted = encryptSecret(value);

  const result = await pool.query(`
    INSERT INTO project_secrets
      (project_id, env_name, secret_ciphertext, secret_iv, secret_auth_tag)
    SELECT p.id, $3, $4, $5, $6
    FROM client_projects p
    JOIN clients c ON c.id = p.client_id
    WHERE p.id = $1 AND c.telegram_user_id = $2
    ON CONFLICT (project_id, env_name)
    DO UPDATE SET
      secret_ciphertext = EXCLUDED.secret_ciphertext,
      secret_iv = EXCLUDED.secret_iv,
      secret_auth_tag = EXCLUDED.secret_auth_tag,
      updated_at = NOW()
    RETURNING env_name, updated_at
  `, [
    projectId,
    String(telegramUserId),
    envName,
    encrypted.ciphertext,
    encrypted.iv,
    encrypted.authTag
  ]);

  if (!result.rowCount) {
    throw new Error('المشروع غير موجود أو لا يخص هذا العميل.');
  }

  return result.rows[0];
}

async function deleteProjectSecret({ telegramUserId, projectId, envName }) {
  if (!telegramUserId || !/^\d+$/.test(String(projectId || ''))) {
    throw new Error('بيانات العميل أو المشروع غير صحيحة.');
  }
  if (typeof envName !== 'string' || !/^[A-Z][A-Z0-9_]{0,99}$/.test(envName)) {
    throw new Error('اسم متغير البيئة غير صالح.');
  }

  const result = await pool.query(`
    DELETE FROM project_secrets ps
    USING client_projects p, clients c
    WHERE ps.project_id = p.id
      AND p.client_id = c.id
      AND ps.project_id = $1
      AND c.telegram_user_id = $2
      AND ps.env_name = $3
    RETURNING ps.env_name
  `, [projectId, String(telegramUserId), envName]);

  return result.rowCount > 0;
}

async function getProjectSecretNames({ telegramUserId, projectId }) {
  if (!telegramUserId || !/^\d+$/.test(String(projectId || ''))) {
    throw new Error('بيانات العميل أو المشروع غير صحيحة.');
  }

  const result = await pool.query(`
    SELECT ps.env_name
    FROM project_secrets ps
    JOIN client_projects p ON p.id = ps.project_id
    JOIN clients c ON c.id = p.client_id
    WHERE ps.project_id = $1
      AND c.telegram_user_id = $2
    ORDER BY ps.env_name
  `, [projectId, String(telegramUserId)]);

  return result.rows.map(row => row.env_name);
}

async function getProjectSecrets({ telegramUserId, projectId }) {
  if (!telegramUserId || !/^\d+$/.test(String(projectId || ''))) {
    throw new Error('بيانات العميل أو المشروع غير صحيحة.');
  }

  const result = await pool.query(`
    SELECT ps.env_name, ps.secret_ciphertext,
           ps.secret_iv, ps.secret_auth_tag
    FROM project_secrets ps
    JOIN client_projects p ON p.id = ps.project_id
    JOIN clients c ON c.id = p.client_id
    WHERE ps.project_id = $1
      AND c.telegram_user_id = $2
    ORDER BY ps.env_name
  `, [projectId, String(telegramUserId)]);

  const secrets = {};
  for (const record of result.rows) {
    secrets[record.env_name] = decryptSecret(record);
  }

  return secrets;
}

module.exports = {
  initProjectDatabase,
  setProjectSecret,
  deleteProjectSecret,
  getProjectSecretNames,
  getProjectSecrets,
  createClientProject,
  createClientProjectWithSession,
  setProjectBusinessType,
  updateProjectName,
  updateClientProjectStatus,
  addConversationMessage,
  getClientProjects,
  getProjectConversation,
  saveProjectSpec,
  logProjectEvent,
  getIntakeSession,
  saveIntakeSession,
  deleteIntakeSession,
  approveProjectSpec,
  ...projectAiJobs,
  ...projectApprovals,
  ...projectRelease,
  ...projectCustomerEstimates
};
