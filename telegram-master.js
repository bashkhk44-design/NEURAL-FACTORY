const { safeErrorSummary } = require('./lib/safe-error-summary');
const { requireApprovedCustomBuildPlan } = require('./orchestration-plan-guard');
const { createOrchestrationSpecFingerprint } = require('./approved-orchestration-plan');
const { createCustomerProjectEstimateFromAnalysis, renderCustomerProjectEstimate } = require('./customer-project-estimate');

function createMasterRuntime(options = {}) {
const env = options.env || (typeof process !== 'undefined' ? process.env : {});
const runtimeDependencies = options.dependencies || (() => {
  require('dotenv').config();
  const grammy = require('grammy');
  return {
    ...grammy,
    ...require('./telegram-admin-auth'),
    ...require('./db'),
    ...require('./bot-runtime'),
    ...require('./project-db'),
    ...require('./project-construction-points'),
    ...require('./intake-bot'),
    ...require('./gemini-analyst'),
    ...require('./ai-designer'),
    ...require('./project-pipeline'),
    ...require('./ai-router'),
    ...require('./project-release'),
    ...require('./deployment-readiness-telegram'),
    ...require('./deployment-preflight-queue'),
    ...require('./capability-registry'),
    ...require('./project-capabilities'),
    ...require('./product-engine-admin-view'),
    ...require('./product-engine-service'),
    ...require('./product-engine-telegram-authorizers'),
    ...require('./product-engine-manual-operations-telegram'),
    ...require('./product-engine-media-owner-telegram'),
    ...require('./product-engine-telegram-runtime'),
    ...require('./product-engine-custom-approval-telegram')
  };
})();

const {
  Bot, Keyboard, InlineKeyboard, isPrivateAdmin,
  pool, verifyDatabaseSchema, insertTelegramBot, assignTelegramBotToProject, acquireTelegramRuntimeLock,
  isTelegramRuntimeLockHeld, releaseTelegramRuntimeLock, setRuntimeLockFailureHandler,
  startBotRuntime, stopBotRuntime, startBotById, stopBotById,
  getRunningBotCount, getBotRuntimeStatus,
  createProjectAiJob, getLatestCompletedProjectAiJob,
  recoverInterruptedProjectAiJobs,
  saveProjectCustomerEstimate, decideProjectCustomerEstimate,
  authorizeProjectExecution, getProjectCustomerExecutionAuthorization, getProjectCustomerEstimateForResend,
  getProjectApprovalState, approveProjectMilestone, buildConstructionPoints,
  startIntakeBot, stopIntakeBot, sendProjectClarificationToClient,
  runProjectPipeline, getGeminiModel, getReleaseCandidate, decideRelease,
  authorizeDeployment, reviewDeploymentReadiness, formatDeploymentReadinessReview,
  enqueueDeploymentPreflight, getLatestDeploymentPreflightJob, formatDeploymentPreflightJob,
  getProduct, getProductCapabilities, getApprovedCapabilityProfile,
  createCapabilityProfile, addCapability, approveCapabilityProfile, rejectCapabilityProfile,
  formatProductEngineAdminStatus,
  createProductEngineService,
  createProductEngineTelegramAuthorizers,
  createProductEngineManualOperationsTelegram,
  createMediaOwnerTelegram,
  createProductEngineTelegramRuntime,
  createProductEngineCustomApprovalTelegram
} = runtimeDependencies;

const { getPageWindow } = require('./project-list-pagination');
const { getEligibleProjectPage } = require('./project-selection-pagination');

const botFactory = options.createBot || ((botToken) => new Bot(botToken, { client: { timeoutSeconds: 45 } }));
const CUSTOMER_BOT_WORKER_MODE = env.CUSTOMER_BOT_WORKER_MODE === 'external';

const token = options.token || env.TELEGRAM_BOT_TOKEN;
const adminId = options.adminId || env.TELEGRAM_ADMIN_ID;

if (!token || !adminId) {
  console.error('إعدادات Telegram ناقصة');
  throw new Error('إعدادات Telegram ناقصة');
}

const bot = botFactory(token);
const pendingAdds = new Map();
const pendingCapabilityActions = new Map();
const pendingCustomerEstimates = new Map();

function isAdmin(ctx) {
  return isPrivateAdmin(ctx, adminId);
}

let manualOperations = null;
let manualOperationsService = null;
if (typeof createProductEngineService === 'function' &&
    typeof createProductEngineTelegramAuthorizers === 'function' &&
    typeof createProductEngineManualOperationsTelegram === 'function') {
  const engineAuthorizers = createProductEngineTelegramAuthorizers({ adminId });
  manualOperationsService = createProductEngineService({
    pool,
    authorizeOwner: engineAuthorizers.authorizeOwner,
    authorizeStaff: engineAuthorizers.authorizeStaff
  });
  manualOperations = createProductEngineManualOperationsTelegram({
    pool,
    service: manualOperationsService,
    isAdmin
  });
  manualOperations.register(bot);
  if (typeof createMediaOwnerTelegram === 'function') {
    createMediaOwnerTelegram({
      pool,
      service: manualOperationsService,
      authorizeOwner: engineAuthorizers.authorizeOwner
    }).register(bot);
  }
}

let customApprovalTelegram = null;
if (typeof createProductEngineTelegramRuntime === 'function' &&
    typeof createProductEngineCustomApprovalTelegram === 'function') {
  const productEngineRuntime = createProductEngineTelegramRuntime({ pool, adminId });
  customApprovalTelegram = createProductEngineCustomApprovalTelegram({
    pool,
    dispatcher: productEngineRuntime.privileged,
    isAdmin
  });
  customApprovalTelegram.register(bot);
}

function designKeyboard(projectId) {
  return new InlineKeyboard().text('🎨 بدء AI DESIGNER', `project:design:${projectId}`);
}

function projectApprovalKeyboard(projectId, designJobId, approvals) {
  const pointsApproved = approvals?.construction_points_approved === true;
  const designApproved = approvals?.design_approved === true;
  const keyboard = new InlineKeyboard()
    .text((pointsApproved ? '✅ ' : '⬜ ') + 'اعتماد نقاط البناء', `project:approve:points:${projectId}:${designJobId}`)
    .row()
    .text((designApproved ? '✅ ' : '⬜ ') + 'اعتماد التصميم', `project:approve:design:${projectId}:${designJobId}`);

  if (pointsApproved && designApproved) {
    keyboard.row().text('🧾 إعداد تقدير العميل وإرساله', `project:estimate:begin:${projectId}`);
  }
  return keyboard;
}

async function sendProjectApprovalPanel(ctx, projectId, designJob) {
  const approvals = await getProjectApprovalState({
    projectId,
    specVersion: designJob.spec_version,
    designJobId: designJob.id,
    adminTelegramId: ctx.from.id
  });

  const specResult = await pool.query(`
    SELECT s.spec
    FROM project_specs s
    JOIN client_projects p ON p.id = s.project_id
    JOIN project_ai_jobs j
      ON j.project_id = p.id
     AND j.spec_version = s.version
     AND j.id = $3
     AND j.job_type = 'design'
     AND j.status = 'completed'
    WHERE p.id = $1
      AND s.version = $2
      AND s.status = 'approved'
      AND p.status = 'spec_approved'
    LIMIT 1
  `, [projectId, designJob.spec_version, designJob.id]);

  const points = buildConstructionPoints(specResult.rows[0]?.spec || {});
  const pointsText = points.sections.length
    ? points.sections.map(section =>
        '• ' + section.label + ': ' + section.value
      ).join('\n').slice(0, 2400)
    : 'لا توجد تفاصيل نصية محفوظة في المواصفات؛ راجع وثيقة التصميم قبل الاعتماد.';

  await ctx.reply(
    '📋 اعتماد المشروع قبل التنفيذ\n\n' +
    '🧩 نقاط البناء المستخرجة من مواصفات العميل:\n' + pointsText + '\n\n' +
    '1. نقاط البناء: ' + (approvals?.construction_points_approved ? '✅ معتمدة' : '⏳ بانتظار اعتمادك') + '\n' +
    '2. وثيقة التصميم: ' + (approvals?.design_approved ? '✅ معتمدة' : '⏳ بانتظار اعتمادك') + '\n\n' +
    'لن يبدأ التنفيذ الكامل إلا بعد اعتماد النقطتين.',
    { reply_markup: projectApprovalKeyboard(projectId, designJob.id, approvals) }
  );
}

async function showProjects(ctx, requestedPage = 0) {
  const countResult = await pool.query(`
    SELECT COUNT(*)::int AS count
    FROM client_projects p
    JOIN clients c ON c.id = p.client_id
  `);
  const total = Number(countResult.rows[0]?.count || 0);
  const pageWindow = getPageWindow(total, requestedPage, 5);
  const result = await pool.query(`
    SELECT
      p.id, p.name, p.business_type, p.status,
      c.first_name, c.telegram_username, c.telegram_user_id
    FROM client_projects p
    JOIN clients c ON c.id = p.client_id
    ORDER BY p.created_at DESC, p.id DESC
    LIMIT $1 OFFSET $2
  `, [pageWindow.pageSize, pageWindow.offset]);

  if (!total) {
    const message = '📁 لا توجد مشاريع مسجلة حالياً.';
    if (ctx.callbackQuery) return ctx.editMessageText(message, { reply_markup: menu() });
    return ctx.reply(message, { reply_markup: menu() });
  }

  const labels = {
    collecting_requirements: 'يجمع المتطلبات',
    spec_approved: 'المواصفات معتمدة',
    completed: 'مكتمل',
    cancelled: 'ملغى'
  };
  const lines = [
    '📁 مشاريع العملاء',
    'الصفحة: ' + (pageWindow.page + 1) + '/' + pageWindow.pageCount +
      ' | الإجمالي: ' + pageWindow.total,
    ''
  ];
  const keyboard = new InlineKeyboard();

  for (const p of result.rows) {
    const client = p.first_name || p.telegram_username || p.telegram_user_id;
    const status = labels[p.status] || p.status;
    lines.push(
      '📁 مشروع رقم ' + p.id +
      '\nالاسم: ' + p.name +
      '\nالعميل: ' + client +
      '\nالنشاط: ' + (p.business_type || 'غير محدد') +
      '\nالحالة: ' + status
    );

    if (p.status === 'spec_approved') {
      keyboard.text('🧠 #' + p.id, 'project:ai:' + p.id)
        .text('🧩 #' + p.id, 'project:capabilities:' + p.id).row();
    }
  }

  if (pageWindow.pageCount > 1) {
    if (pageWindow.page > 0) keyboard.text('⬅️ السابق', 'projects:page:' + (pageWindow.page - 1));
    if (pageWindow.page < pageWindow.pageCount - 1) keyboard.text('التالي ➡️', 'projects:page:' + (pageWindow.page + 1));
  }

  const message = lines.join('\n\n');
  if (ctx.callbackQuery) {
    return ctx.editMessageText(message, { reply_markup: keyboard });
  }
  return ctx.reply(message, { reply_markup: keyboard });
}

async function showProductEngines(ctx) {
  const message = formatProductEngineAdminStatus();
  if (ctx.callbackQuery) return ctx.editMessageText(message, { reply_markup: menu() });
  return ctx.reply(message, { reply_markup: menu() });
}

async function showAddProjectChoices(ctx, requestedPage = 0) {
  const pending = pendingAdds.get(ctx.from.id);
  if (!pending || pending.step !== 'project' || !pending.token) {
    return ctx.reply('انتهت جلسة إضافة البوت. أعد العملية من قائمة الإدارة.', { reply_markup: menu() });
  }
  const { projects, pageWindow } = await getEligibleProjectPage(pool, requestedPage, 10);
  if (!pageWindow.total) {
    pendingAdds.delete(ctx.from.id);
    return ctx.reply('تم التحقق من Token، لكن لا يوجد مشروع مستوفٍ لشروط التسجيل والتشغيل حالياً.', { reply_markup: menu() });
  }
  const keyboard = new InlineKeyboard();
  for (const project of projects) keyboard.text((project.name || 'مشروع') + ' #' + project.id, 'bot:add-project:' + project.id).row();
  if (pageWindow.pageCount > 1) {
    if (pageWindow.page > 0) keyboard.text('⬅️ السابق', 'bot:add-project-page:' + (pageWindow.page - 1));
    if (pageWindow.page < pageWindow.pageCount - 1) keyboard.text('التالي ➡️', 'bot:add-project-page:' + (pageWindow.page + 1));
  }
  return ctx.reply('تم التحقق من Token بنجاح. اختر المشروع المعتمد الذي سيتبع له هذا البوت. لن يتم حفظ البوت أو تشغيله قبل ربطه بالمشروع.\nصفحة ' +
    (pageWindow.page + 1) + '/' + pageWindow.pageCount + ' | الإجمالي: ' + pageWindow.total, { reply_markup: keyboard });
}

async function showAssignProjectChoices(ctx, botId, requestedPage = 0) {
  const { projects, pageWindow } = await getEligibleProjectPage(pool, requestedPage, 10);
  if (!pageWindow.total) return ctx.reply('لا توجد مشاريع مستوفية لشروط ربط البوت حالياً.');
  const keyboard = new InlineKeyboard();
  for (const project of projects) keyboard.text((project.name || 'مشروع') + ' #' + project.id,
    'bot:assign-project:' + botId + ':' + project.id).row();
  if (pageWindow.pageCount > 1) {
    if (pageWindow.page > 0) keyboard.text('⬅️ السابق', 'bot:assign-page:' + botId + ':' + (pageWindow.page - 1));
    if (pageWindow.page < pageWindow.pageCount - 1) keyboard.text('التالي ➡️', 'bot:assign-page:' + botId + ':' + (pageWindow.page + 1));
  }
  return ctx.reply('اختر المشروع المعتمد لربط البوت #' + botId + '. لا يمكن نقل بوت مرتبط مسبقاً إلى مشروع آخر.\nصفحة ' +
    (pageWindow.page + 1) + '/' + pageWindow.pageCount + ' | الإجمالي: ' + pageWindow.total, { reply_markup: keyboard });
}

function menu() {
  return new Keyboard()
    .text('🤖 البوتات').text('📁 المشاريع').row()
    .text('➕ إضافة بوت').text('📊 الإحصائيات').row()
    .text('⚙️ الإعدادات').text('🧠 المحركات').row()
    .text('🧾 العمليات اليدوية').row()
    .text('🏠 الرئيسية')
    .resized();
}

async function getBots() {
  const result = await pool.query(
    'SELECT id, name, username, active, client_id, project_id, update_transport FROM telegram_bots ORDER BY id DESC'
  );
  return result.rows;
}

async function getExternalBotRuntimeStatuses(botIds) {
  if (!CUSTOMER_BOT_WORKER_MODE || !botIds.length) return new Map();
  const result = await pool.query(
    'SELECT bot_id, status, worker_id, last_heartbeat_at FROM bot_runtime_status WHERE bot_id = ANY($1::bigint[])',
    [botIds]
  );
  return new Map(result.rows.map(row => [String(row.bot_id), row]));
}

async function queueCustomerBotAction(botId, action, requestedBy) {
  if (!['start', 'stop', 'restart'].includes(action)) throw new Error('Invalid bot action');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(`
      SELECT b.id, s.worker_id
      FROM telegram_bots b
      LEFT JOIN bot_runtime_status s ON s.bot_id = b.id
      WHERE b.id = $1
      FOR UPDATE OF b
    `, [botId]);
    if (!found.rowCount) throw new Error('لم يتم العثور على البوت.');
    const targetWorkerId = found.rows[0].worker_id || null;
    await client.query(
      'UPDATE telegram_bots SET active = $2 WHERE id = $1',
      [botId, action !== 'stop']
    );
    await client.query(`
      INSERT INTO bot_runtime_commands
        (bot_id, action, status, target_worker_id, requested_by)
      VALUES ($1, $2, 'queued', $3, $4)
    `, [botId, action, targetWorkerId, String(requestedBy)]);
    await client.query('COMMIT');
    return { botId: String(botId), action, targetWorkerId };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    client.release();
  }
}

async function showBots(ctx, requestedPage = 0) {
  const bots = await getBots();
  if (!bots.length) return ctx.reply('🤖 لا توجد بوتات مسجلة حالياً.');

  const pageSize = 10;
  const pageCount = Math.max(1, Math.ceil(bots.length / pageSize));
  const page = Math.min(Math.max(0, Number(requestedPage) || 0), pageCount - 1);
  const visible = bots.slice(page * pageSize, (page + 1) * pageSize);
  const externalStatuses = await getExternalBotRuntimeStatuses(visible.map(b => b.id));
  const statusLabels = {
    running: '🟢 يعمل',
    starting: '🟡 يبدأ',
    retrying: '🟠 يعيد',
    stopped: '🔴 متوقف',
    conflict: '⛔ تعارض',
    unauthorized: '⛔ Token',
    error: '❌ خطأ',
    not_loaded: '⚪ غير محمّل'
  };
  const keyboard = new InlineKeyboard();
  const lines = [
    '🤖 إدارة البوتات',
    'الصفحة: ' + (page + 1) + '/' + pageCount + ' | الإجمالي: ' + bots.length,
    'الحالة التشغيلية من runtime، وليست مجرد حالة التفعيل.',
    ''
  ];

  for (const b of visible) {
    const external = externalStatuses.get(String(b.id));
    const runtimeStatus = CUSTOMER_BOT_WORKER_MODE
      ? (external?.status || 'not_loaded')
      : getBotRuntimeStatus(b.id);
    lines.push(
      '#' + b.id + ' ' + b.name +
      (b.username ? ' (@' + b.username + ')' : '') +
      '\n' + (statusLabels[runtimeStatus] || runtimeStatus) +
      (CUSTOMER_BOT_WORKER_MODE && external?.worker_id ? ' | العامل: ' + external.worker_id.slice(0, 8) : '') +
      ' | ' + (b.active ? 'مفعّل' : 'معطّل') +
      ' | المشروع: ' + (b.project_id ? '#' + b.project_id : 'غير مربوط')
    );
    if (!b.project_id || !b.client_id) {
      keyboard.text('🔗 ربط بمشروع', 'bot:assign:' + b.id).row();
    } else if (b.active) {
      keyboard.text('⏹ #' + b.id, 'bot:stop:' + b.id)
        .text('🔄', 'bot:restart:' + b.id).row();
    } else {
      keyboard.text('▶️ #' + b.id, 'bot:start:' + b.id).row();
    }
  }

  if (pageCount > 1) {
    if (page > 0) keyboard.text('⬅️ السابق', 'bots:page:' + (page - 1));
    if (page < pageCount - 1) keyboard.text('التالي ➡️', 'bots:page:' + (page + 1));
  }

  const message = lines.join('\n');
  if (ctx.callbackQuery) {
    return ctx.editMessageText(message, { reply_markup: keyboard });
  }
  return ctx.reply(message, { reply_markup: keyboard });
}

async function showStats(ctx) {
  const bots = await getBots();
  const active = bots.filter(b => b.active).length;
  let running = getRunningBotCount();
  if (CUSTOMER_BOT_WORKER_MODE) {
    const result = await pool.query("SELECT COUNT(*)::int AS count FROM bot_runtime_status WHERE status = 'running' AND last_heartbeat_at >= NOW() - INTERVAL '2 minutes'");
    running = Number(result.rows[0]?.count || 0);
  }
  return ctx.reply(
    '📊 إحصائيات BOSS BOT MASTER\n\n' +
    'إجمالي البوتات: ' + bots.length + '\n' +
    'مفعّلة في قاعدة البيانات: ' + active + '\n' +
    'تعمل فعلياً في هذه العملية: ' + running + '\n' +
    'غير العاملة فعلياً حالياً: ' + Math.max(0, active - running) + '\n' +
    'الحد التشغيلي الحالي: 100 بوت'
  );
}

bot.command('start', async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply('⛔ غير مصرح لك.');

  return ctx.reply(
    '👑 BOSS BOT MASTER\n\nأهلاً بك في مركز إدارة جميع البوتات.',
    { reply_markup: menu() }
  );
});

bot.command('id', async (ctx) => {
  await ctx.reply(`Telegram ID: ${ctx.from.id}`);
});

bot.command('cancel', async (ctx) => {
  if (!isAdmin(ctx)) return;
  pendingAdds.delete(ctx.from.id);
  await ctx.reply('تم إلغاء عملية إضافة البوت.', {
    reply_markup: menu()
  });
});

bot.command('bots', async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply('⛔ غير مصرح لك.');
  await showBots(ctx);
});

bot.command('stats', async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply('⛔ غير مصرح لك.');
  await showStats(ctx);
});

bot.callbackQuery(/^bots:page:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  await ctx.answerCallbackQuery();
  return showBots(ctx, Number(ctx.match[1]));
});

bot.callbackQuery(/^projects:page:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  await ctx.answerCallbackQuery();
  return showProjects(ctx, Number(ctx.match[1]));
});

bot.callbackQuery(/^bot:(start|stop|restart):(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  const action = ctx.match[1];
  const botId = Number(ctx.match[2]);
  await ctx.answerCallbackQuery({ text: 'جارٍ تنفيذ الأمر...' });
  try {
    if (CUSTOMER_BOT_WORKER_MODE) {
      const queued = await queueCustomerBotAction(botId, action, ctx.from.id);
      return ctx.reply(
        (action === 'stop' ? '⏹' : action === 'restart' ? '🔄' : '▶️') +
        ' تم إرسال أمر ' + action + ' للبوت رقم ' + botId +
        '.\nالعامل الموزع سينفذ الأمر، ويمكنك متابعة الحالة من قائمة البوتات.'
      );
    }
    if (action === 'stop') {
      await pool.query('UPDATE telegram_bots SET active = FALSE WHERE id = $1', [botId]);
      await stopBotById(botId);
      return ctx.reply('⏹ تم إيقاف البوت رقم ' + botId + ' وتعطيل تشغيله التلقائي.');
    }
    if (action === 'start') {
      const saved = await pool.query('UPDATE telegram_bots SET active = TRUE WHERE id = $1 RETURNING id', [botId]);
      if (!saved.rowCount) return ctx.reply('لم يتم العثور على البوت.');
      await startBotById(botId);
      return ctx.reply('▶️ تم تفعيل طلب تشغيل البوت رقم ' + botId + '. راجع حالته من قائمة البوتات.');
    }
    const saved = await pool.query('UPDATE telegram_bots SET active = TRUE WHERE id = $1 RETURNING id', [botId]);
    if (!saved.rowCount) return ctx.reply('لم يتم العثور على البوت.');
    await stopBotById(botId);
    await startBotById(botId);
    return ctx.reply('🔄 أُعيد تشغيل البوت رقم ' + botId + '.');
  } catch (error) {
    console.error('CUSTOMER BOT MANAGEMENT ERROR:', botId, safeErrorSummary(error, 'Customer bot management failed'));
    return ctx.reply('❌ تعذر تنفيذ الأمر للبوت رقم ' + botId + '. حاول لاحقاً أو راجع سجل الإدارة.');
  }
});


async function getApprovedProjectForAnalysis(projectId) {
  const result = await pool.query(`
    SELECT
      p.id AS project_id,
      p.name AS project_name,
      p.business_type,
      p.status,
      c.telegram_user_id,
      c.telegram_username,
      c.first_name,
      s.version AS spec_version,
      s.spec
    FROM client_projects p
    JOIN clients c ON c.id = p.client_id
    JOIN LATERAL (
      SELECT version, spec
      FROM project_specs
      WHERE project_id = p.id AND status = 'approved'
      ORDER BY version DESC
      LIMIT 1
    ) s ON TRUE
    WHERE p.id = $1 AND p.status = 'spec_approved'
  `, [projectId]);

  return result.rows[0] || null;
}

async function showCapabilityDraft(ctx, profileId) {
  const result = await pool.query(
    `SELECT p.id, p.project_id, p.spec_version, p.profile_version, p.product_key, p.product_version, p.status,
            i.capability_key, i.capability_version, i.enabled, cd.display_name
     FROM project_capability_profiles p
     LEFT JOIN project_capability_items i ON i.profile_id = p.id
     LEFT JOIN capability_definitions cd ON cd.capability_key = i.capability_key AND cd.version = i.capability_version
     WHERE p.id = $1 ORDER BY i.capability_key`,
    [profileId]
  );
  if (!result.rowCount) return ctx.reply('ملف القدرات غير موجود.');
  const profile = result.rows[0];
  if (profile.status !== 'draft') return ctx.reply('ملف القدرات ليس مسودة قابلة للتعديل.');
  const capabilities = (await getProductCapabilities(profile.product_key, profile.product_version)).filter(item => item.status === 'active');
  const selected = new Set(result.rows.filter(row => row.capability_key).map(row => row.capability_key + '@' + row.capability_version));
  const keyboard = new InlineKeyboard();
  for (let index = 0; index < capabilities.length; index += 1) {
    const item = capabilities[index];
    if (selected.has(item.capability_key + '@' + item.capability_version)) continue;
    if (item.required) {
      keyboard.text('🔒 تفعيل ' + item.display_name, 'project:cap:add:' + profile.id + ':' + index + ':1').row();
    } else {
      keyboard.text('✅ تفعيل ' + item.display_name, 'project:cap:add:' + profile.id + ':' + index + ':1')
        .text('◻️ معطلة', 'project:cap:add:' + profile.id + ':' + index + ':0').row();
    }
  }
  if (selected.size) keyboard.text('✅ اعتماد ملف القدرات', 'project:capabilities:approve:' + profile.id).row();
  keyboard.text('❌ رفض المسودة', 'project:capabilities:reject:' + profile.id);
  const lines = ['🧩 إعداد ملف القدرات — مسودة', 'المشروع: #' + profile.project_id,
    'المواصفات: v' + profile.spec_version, 'الملف: v' + profile.profile_version,
    'المنتج: ' + profile.product_key + ' v' + profile.product_version, '', 'القدرات المختارة:'];
  if (!selected.size) lines.push('لم تتم إضافة قدرات بعد.');
  for (const item of result.rows) if (item.capability_key) {
    lines.push('• ' + item.display_name + ' (' + item.capability_key + ' v' + item.capability_version + ') — ' + (item.enabled ? 'مفعّلة' : 'متوقفة'));
  }
  lines.push('', 'اختر قدرة لإضافتها ثم أرسل إعداداتها بصيغة JSON. لا ترسل كلمات مرور أو Tokens أو مفاتيح سرية.');
  return ctx.reply(lines.join('\n'), { reply_markup: keyboard });
}

bot.callbackQuery(/^project:capabilities:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  const projectId = Number(ctx.match[1]);
  await ctx.answerCallbackQuery();
  try {
    const result = await pool.query(
      `SELECT p.id, p.name, p.business_type, p.status,
              s.version AS spec_version
       FROM client_projects p
       JOIN LATERAL (
         SELECT version FROM project_specs
         WHERE project_id = p.id AND status = 'approved'
         ORDER BY version DESC LIMIT 1
       ) s ON TRUE
       WHERE p.id = $1 LIMIT 1`,
      [projectId]
    );
    if (!result.rowCount) return ctx.reply('المشروع غير موجود أو لا يملك مواصفات معتمدة.');
    const project = result.rows[0];
    if (project.status !== 'spec_approved') return ctx.reply('لا يمكن مراجعة قدرات هذا المشروع قبل اعتماد مواصفاته.');
    const productKey = project.business_type === 'other' ? 'custom' : project.business_type;
    const product = await getProduct(productKey, 1);
    if (!product || product.status !== 'active') {
      return ctx.reply('🧩 سجل القدرات\n\nنوع المنتج (' + productKey +
        ') غير مسجل بإصدار نشط في كتالوج المصنع. لن نخمن القدرات أو ننشئ ملفاً افتراضياً.');
    }
    const capabilities = await getProductCapabilities(productKey, 1);
    const approved = await getApprovedCapabilityProfile(projectId, project.spec_version);
    const lines = [
      '🧩 سجل قدرات المشروع #' + projectId,
      'المنتج: ' + product.display_name + ' v' + product.version,
      'نسخة المواصفات: ' + project.spec_version,
      'حالة ملف القدرات: ' + (approved ? 'معتمد' : 'لا يوجد ملف قدرات معتمد'),
      ''
    ];
    if (!capabilities.length) {
      lines.push('لا توجد قدرات معرفة لهذا المنتج حتى الآن.');
      lines.push('وجود المنتج في الكتالوج لا يعني أن محركاته منفذة أو مختبرة.');
    } else {
      for (const item of capabilities) {
        lines.push((item.required ? '🔒 إلزامية' : '◻️ اختيارية') +
          ' | ' + item.capability_key + ' v' + item.capability_version +
          ' | افتراضي: ' + (item.default_enabled ? 'مفعّلة' : 'متوقفة') +
          ' | الحالة: ' + item.status);
      }
    }
    const keyboard = new InlineKeyboard();
    if (!approved && capabilities.length) keyboard.text('➕ إنشاء / متابعة مسودة القدرات', 'project:capabilities:create:' + projectId);
    lines.push('', approved ? 'ملف القدرات معتمد وثابت.' :
      capabilities.length ? 'يمكنك إنشاء مسودة وإضافة القدرات المعرفة ثم اعتمادها بعد التحقق.' :
      'لا يمكن إنشاء ملف قبل تسجيل قدرات فعلية لهذا المنتج.');
    return ctx.reply(lines.join('\n'), { reply_markup: keyboard });
  } catch (error) {
    console.error('PROJECT CAPABILITY REVIEW ERROR:', safeErrorSummary(error, 'Capability review failed'));
    return ctx.reply('تعذر قراءة سجل القدرات لهذا المشروع. لم يتم إجراء أي تعديل.');
  }
});

bot.callbackQuery(/^project:capabilities:create:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  const projectId = Number(ctx.match[1]);
  await ctx.answerCallbackQuery();
  try {
    const result = await pool.query(
      `SELECT p.business_type, s.version AS spec_version FROM client_projects p
       JOIN LATERAL (SELECT version FROM project_specs WHERE project_id = p.id AND status = 'approved' ORDER BY version DESC LIMIT 1) s ON TRUE
       WHERE p.id = $1 AND p.status = 'spec_approved'`,
      [projectId]
    );
    if (!result.rowCount) return ctx.reply('المشروع غير موجود أو مواصفاته ليست معتمدة.');
    const productKey = result.rows[0].business_type === 'other' ? 'custom' : result.rows[0].business_type;
    const product = await getProduct(productKey, 1);
    if (!product || product.status !== 'active') return ctx.reply('إصدار المنتج غير نشط أو غير مسجل.');
    const capabilities = (await getProductCapabilities(productKey, 1)).filter(item => item.status === 'active');
    if (!capabilities.length) return ctx.reply('لا توجد قدرات مسجلة لهذا المنتج بعد. لن ننشئ ملفاً فارغاً أو نفترض محركات غير موجودة.');
    const draft = await pool.query(
      `SELECT id FROM project_capability_profiles WHERE project_id = $1 AND spec_version = $2 AND status = 'draft' ORDER BY profile_version DESC LIMIT 1`,
      [projectId, result.rows[0].spec_version]
    );
    const profile = draft.rowCount ? draft.rows[0] : await createCapabilityProfile({
      projectId, specVersion: result.rows[0].spec_version, productKey, productVersion: 1
    });
    return showCapabilityDraft(ctx, profile.id);
  } catch (error) {
    return ctx.reply('تعذر إنشاء مسودة القدرات. حاول لاحقاً.');
  }
});

bot.callbackQuery(/^project:cap:add:(\d+):(\d+):([01])$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  const profileId = Number(ctx.match[1]), capabilityIndex = Number(ctx.match[2]), enabled = ctx.match[3] === '1';
  await ctx.answerCallbackQuery();
  try {
    const result = await pool.query('SELECT status, product_key, product_version FROM project_capability_profiles WHERE id = $1', [profileId]);
    if (!result.rowCount || result.rows[0].status !== 'draft') return ctx.reply('المسودة غير موجودة أو غير قابلة للتعديل.');
    const capabilities = (await getProductCapabilities(result.rows[0].product_key, result.rows[0].product_version)).filter(item => item.status === 'active');
    const allowed = capabilities[capabilityIndex];
    if (!allowed || (allowed.required && !enabled)) return ctx.reply('هذه القدرة غير متاحة أو لا يمكن تعطيلها لأنها إلزامية.');
    pendingCapabilityActions.set(ctx.from.id, {
      step: 'configuration', profileId, capabilityKey: allowed.capability_key,
      capabilityVersion: Number(allowed.capability_version), enabled
    });
    return ctx.reply('أرسل إعدادات ' + allowed.capability_key +
      ' ككائن JSON.\nلا ترسل أي أسرار. مثال: {"mode":"basic"}\nللإلغاء أرسل: إلغاء');
  } catch (error) {
    return ctx.reply('تعذر بدء إعداد القدرة. حاول لاحقاً.');
  }
});

bot.callbackQuery(/^project:capabilities:approve:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  const profileId = Number(ctx.match[1]);
  await ctx.answerCallbackQuery({ text: 'جارٍ التحقق والاعتماد...' });
  try {
    const approved = await approveCapabilityProfile(profileId, String(ctx.from.id));
    return ctx.reply('✅ تم اعتماد ملف القدرات للمشروع #' + approved.project_id +
      '\nالبصمة SHA-256: ' + approved.snapshot_sha256 +
      '\nالملف ثابت الآن. لم يتم تفعيل النشر أو التشغيل.');
  } catch (error) {
    return ctx.reply('لم يتم اعتماد ملف القدرات. حاول لاحقاً.');
  }
});

bot.callbackQuery(/^project:capabilities:reject:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  const profileId = Number(ctx.match[1]);
  const result = await pool.query('SELECT status FROM project_capability_profiles WHERE id = $1', [profileId]);
  if (!result.rowCount || result.rows[0].status !== 'draft') return ctx.answerCallbackQuery({ text: 'المسودة غير قابلة للرفض.' });
  await ctx.answerCallbackQuery();
  pendingCapabilityActions.set(ctx.from.id, { step: 'rejection_reason', profileId });
  return ctx.reply('أرسل سبب رفض ملف القدرات. للإلغاء أرسل: إلغاء');
});

bot.callbackQuery(/^project:ai:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  }

  const projectId = Number(ctx.match[1]);
  await ctx.answerCallbackQuery({ text: 'تم تسجيل طلب التحليل.' });

  try {
    const project = await getApprovedProjectForAnalysis(projectId);
    if (!project) return ctx.reply('تعذر العثور على المشروع أو لا توجد مواصفات معتمدة له.');

    const job = await createProjectAiJob({ projectId, adminTelegramId: ctx.from.id });
    if (Number(job.spec_version) !== Number(project.spec_version)) {
      return ctx.reply('تغير إصدار المواصفات أثناء تجهيز التحليل. أعد تحميل المشروع قبل المتابعة.');
    }

    if (job.status === 'completed') {
      const analysis = job.analysis || {};
      await ctx.reply('هذا الإصدار محلل مسبقاً. التقرير المحفوظ:');
      const report = String(analysis.text || 'لا يوجد تقرير نصي محفوظ.');
      for (let i = 0; i < report.length; i += 3500) await ctx.reply(report.slice(i, i + 3500));
      if (analysis.readiness === 'ready_for_design') {
        await ctx.reply('اجتاز التحليل بوابة الجاهزية. يمكنك بدء التصميم:', {
          reply_markup: designKeyboard(projectId)
        });
      } else {
        const questions = analysis.structured?.blockingQuestions || [];
        if (questions.length) {
          await ctx.reply('⛔ توجد نقاط حاسمة تحتاج إجابة العميل قبل التصميم. أرسل السؤال التالي فقط:', {
            reply_markup: new InlineKeyboard().text(
              'إرسال السؤال التالي للعميل',
              'project:clarify:' + projectId + ':' + job.spec_version + ':0'
            )
          });
        } else {
          await ctx.reply('⛔ التحليل لم يمنح موافقة التصميم. راجع المخاطر والأسئلة المفتوحة في التقرير.');
        }
      }
      return;
    }

    if (job.status === 'running') {
      return ctx.reply('⏳ تحليل هذا المشروع قيد التنفيذ بالفعل.');
    }

    await ctx.reply(
      '🕒 تم وضع AI ANALYST في طابور التنفيذ الخلفي للمشروع #' + projectId +
      '\nسيعالج العامل المهمة ويحفظ النتيجة ويرسل التقرير عند اكتمالها.'
    );
  } catch (error) {
    console.error('PROJECT AI HANDLER ERROR:', safeErrorSummary(error, 'Project analysis failed'));
    await ctx.reply('❌ تعذر تجهيز مهمة التحليل. تحقق من قاعدة البيانات وحالة اعتماد المشروع.');
  }
});

bot.callbackQuery(/^project:clarify:(\d+):(\d+):(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });

  const projectId = Number(ctx.match[1]);
  const specVersion = Number(ctx.match[2]);
  const questionIndex = Number(ctx.match[3]);

  try {
    if (typeof sendProjectClarificationToClient !== 'function') {
      await ctx.answerCallbackQuery({ text: 'قناة استقبال العملاء غير متاحة.' });
      return ctx.reply('لم يتم إنشاء طلب توضيح؛ قناة استقبال العملاء غير متصلة.');
    }

    const project = await getApprovedProjectForAnalysis(projectId);
    if (!project || Number(project.spec_version) !== specVersion) {
      await ctx.answerCallbackQuery({ text: 'انتهت صلاحية السؤال.' });
      return ctx.reply('تغير إصدار المواصفات. لن نرسل سؤالاً مبنياً على تحليل قديم.');
    }

    const analysisJob = await getLatestCompletedProjectAiJob({ projectId, jobType: 'analysis' });
    if (!analysisJob || Number(analysisJob.spec_version) !== specVersion) {
      await ctx.answerCallbackQuery({ text: 'نتيجة التحليل لم تعد حديثة.' });
      return ctx.reply('أعد تحليل أحدث إصدار معتمد قبل إرسال سؤال توضيحي.');
    }

    const questions = analysisJob.analysis?.structured?.blockingQuestions || [];
    if (!Number.isSafeInteger(questionIndex) || questionIndex < 0 || !questions[questionIndex]?.question) {
      await ctx.answerCallbackQuery({ text: 'السؤال غير موجود.' });
      return ctx.reply('لم أجد هذا السؤال ضمن نتيجة التحليل المحفوظة.');
    }

    const request = await sendProjectClarificationToClient({
      projectId,
      specVersion,
      questionIndex,
      question: questions[questionIndex].question,
      adminTelegramId: ctx.from.id
    });
    await ctx.answerCallbackQuery({ text: 'تم إرسال السؤال إلى العميل.' });
    return ctx.reply(
      '📨 تم إرسال السؤال مباشرة إلى العميل المرتبط بالمشروع #' + projectId +
      '\nمعرف طلب الاستيضاح: ' + request.requestId +
      '\nنسخة المواصفات: v' + specVersion +
      '\n\nسيُحفظ جواب العميل في إصدار جديد، ولن يُستخدم التحليل القديم للتصميم.'
    );
  } catch (error) {
    console.error('PROJECT CLARIFICATION START ERROR:', safeErrorSummary(error, 'Project clarification failed'));
    await ctx.answerCallbackQuery({ text: 'تعذر إرسال السؤال.' });
    return ctx.reply('❌ لم يتم إرسال السؤال. حاول لاحقاً.');
  }
});

bot.callbackQuery(/^project:design:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });

  const projectId = Number(ctx.match[1]);
  await ctx.answerCallbackQuery({ text: 'تم استلام طلب التصميم.' });

  try {
    const project = await getApprovedProjectForAnalysis(projectId);
    if (!project) return ctx.reply('تعذر العثور على مشروع معتمد.');

    const analysisJob = await getLatestCompletedProjectAiJob({ projectId, jobType: 'analysis' });
    if (!analysisJob || !analysisJob.analysis?.text ||
        Number(analysisJob.spec_version) !== Number(project.spec_version)) {
      return ctx.reply('يجب إكمال AI ANALYST على أحدث إصدار معتمد أولاً.');
    }
    if (analysisJob.analysis.readiness !== 'ready_for_design') {
      return ctx.reply('⛔ لا يمكن بدء التصميم: نتيجة التحليل الحالية تتطلب توضيحات أو معالجة مخاطر أولاً.');
    }
    try {
      requireApprovedCustomBuildPlan(analysisJob.analysis.orchestrationPlan, 'AI DESIGNER enqueue', createOrchestrationSpecFingerprint(project.spec));
    } catch (_) {
      return ctx.reply('⛔ لا يمكن بدء التصميم: خطة العقل المركزي غير موجودة أو غير معتمدة أو لا تسمح بمسار البناء المخصص. أعد جمع المتطلبات واعتماد إصدار جديد قبل المتابعة.');
    }

    const job = await createProjectAiJob({
      projectId,
      adminTelegramId: ctx.from.id,
      jobType: 'design'
    });
    if (Number(job.spec_version) !== Number(analysisJob.spec_version)) {
      return ctx.reply('تغير إصدار المواصفات أثناء تجهيز مهمة التصميم. أعد تحليل الإصدار الحالي.');
    }

    if (job.status === 'completed' && job.analysis?.text) {
      await ctx.reply('🎨 التصميم محفوظ مسبقاً:');
      for (let i = 0; i < job.analysis.text.length; i += 3500) {
        await ctx.reply(job.analysis.text.slice(i, i + 3500));
      }
      await sendProjectApprovalPanel(ctx, projectId, job);
      return;
    }
    if (job.status === 'running') {
      return ctx.reply('⏳ تصميم هذا المشروع قيد التنفيذ بالفعل.');
    }
    await ctx.reply(
      '🎨 تم وضع AI DESIGNER في طابور التنفيذ الخلفي للمشروع #' + projectId +
      '. سيبدأ بعد التحقق من نتيجة ANALYST الحالية.'
    );
  } catch (error) {
    console.error('PROJECT DESIGN HANDLER ERROR:', safeErrorSummary(error, 'Project design failed'));
    await ctx.reply('❌ تعذر تجهيز مهمة التصميم. تحقق من قاعدة البيانات وحالة التحليل.');
  }
});

bot.callbackQuery(/^project:design:review:(\d+):(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });

  const projectId = Number(ctx.match[1]);
  const designJobId = Number(ctx.match[2]);
  try {
    const result = await pool.query(`
      SELECT j.*
      FROM project_ai_jobs j
      JOIN client_projects p ON p.id = j.project_id
      JOIN LATERAL (
        SELECT version FROM project_specs
        WHERE project_id = p.id AND status = 'approved'
        ORDER BY version DESC LIMIT 1
      ) current_spec ON current_spec.version = j.spec_version
      WHERE j.id = $1 AND j.project_id = $2
        AND j.job_type = 'design' AND j.status = 'completed'
        AND p.status = 'spec_approved'
      LIMIT 1
    `, [designJobId, projectId]);

    if (!result.rows[0]) {
      await ctx.answerCallbackQuery({ text: 'التصميم غير متاح أو قديم.' });
      return ctx.reply('لم أجد وثيقة تصميم مكتملة ومطابقة لآخر نسخة معتمدة.');
    }
    await ctx.answerCallbackQuery({ text: 'تم تحميل وثيقة التصميم.' });
    await sendProjectApprovalPanel(ctx, projectId, result.rows[0]);
  } catch (error) {
    console.error('PROJECT DESIGN REVIEW ERROR:', safeErrorSummary(error, 'Design review failed'));
    await ctx.answerCallbackQuery({ text: 'تعذر تحميل التصميم.' });
    await ctx.reply('تعذر تحميل لوحة اعتماد التصميم.');
  }
});


bot.callbackQuery(/^project:approve:(points|design):(\d+):(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  }

  const approvalType = ctx.match[1] === 'points' ? 'construction_points' : 'design';
  const projectId = Number(ctx.match[2]);
  const designJobId = Number(ctx.match[3]);

  await ctx.answerCallbackQuery({ text: 'جارٍ حفظ الاعتماد...' });

  try {
    const approved = await approveProjectMilestone({
      projectId,
      designJobId,
      approvalType,
      adminTelegramId: ctx.from.id
    });

    const pointsApproved = approved.construction_points_approved === true;
    const designApproved = approved.design_approved === true;

    await ctx.reply(
      '✅ تم حفظ الاعتماد في قاعدة البيانات.\n\n' +
      'نقاط البناء: ' + (pointsApproved ? '✅ معتمدة' : '⏳ بانتظار الاعتماد') + '\n' +
      'التصميم: ' + (designApproved ? '✅ معتمد' : '⏳ بانتظار الاعتماد') + '\n\n' +
      (pointsApproved && designApproved
        ? 'اكتمل الاعتمادان. أصبح بإمكانك بدء التنفيذ الكامل.'
        : 'اعتمد النقطة المتبقية لإتاحة التنفيذ الكامل.'),
      { reply_markup: projectApprovalKeyboard(projectId, designJobId, approved) }
    );
  } catch (error) {
    console.error('PROJECT APPROVAL ERROR:', safeErrorSummary(error, 'Project approval failed'));
    await ctx.reply('❌ لم يتم حفظ الاعتماد. حاول لاحقاً.');
  }
});

bot.callbackQuery(/^project:estimate:begin:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  const projectId = Number(ctx.match[1]);
  try {
    const project = await getApprovedProjectForAnalysis(projectId);
    if (!project) throw new Error('المشروع غير متاح أو لا يملك مواصفات معتمدة.');
    const designJob = await getLatestCompletedProjectAiJob({ projectId, jobType: 'design' });
    if (!designJob || Number(designJob.spec_version) !== Number(project.spec_version)) {
      throw new Error('يجب إكمال تصميم الإصدار الحالي قبل إعداد التقدير.');
    }
    const approvals = await getProjectApprovalState({
      projectId, specVersion: project.spec_version,
      designJobId: designJob.id, adminTelegramId: ctx.from.id
    });
    if (!approvals?.construction_points_approved || !approvals?.design_approved) {
      throw new Error('اعتمد نقاط البناء ووثيقة التصميم أولاً قبل إرسال التقدير للعميل.');
    }
    const analysisJob = await getLatestCompletedProjectAiJob({ projectId, jobType: 'analysis' });
    if (!analysisJob || Number(analysisJob.spec_version) !== Number(project.spec_version) ||
        !analysisJob.analysis?.structured || !analysisJob.analysis?.orchestrationPlan) {
      throw new Error('يجب إكمال تحليل AI ANALYST للإصدار الحالي قبل إعداد التقدير.');
    }
    pendingCustomerEstimates.set(ctx.from.id, {
      projectId, specVersion: Number(project.spec_version), customerTelegramId: String(project.telegram_user_id)
    });
    await ctx.answerCallbackQuery({ text: 'أرسل تفاصيل التقدير بصيغة JSON.' });
    return ctx.reply(
      'أرسل تقدير المشروع بصيغة JSON وفق الحقول: currency وexpectedCostItems وworkPlan وlabor وaiUsage وinfrastructure وcontingency وrisks وassumptions. ' +
      'كل مهمة في workPlan تحتاج id وdurationDays {min,max} وdependsOn. كل بند تكلفة متوقع يجب أن يظهر في expectedCostItems وأن يطابق مفتاحه في labor أو aiUsage أو infrastructure. ' +
      'كل سعر يحتاج currency وcertainty وsource؛ استخدم confirmed فقط مع verifiedAt صالح، وإلا استخدم estimated. تكاليف AI يدفعها المصنع دائماً ولا يجوز إسنادها للعميل. لا تخمّن الأسعار.\\n\\n' +
      'مثال هيكلي:\\n' +
      '`{"currency":"USD","expectedCostItems":["labor:Developer","ai:provider:model:analysis","infrastructure:Hosting"],"workPlan":[{"id":"analysis","title":"التحليل","dependsOn":[],"durationDays":{"min":1,"max":2}},{"id":"build","title":"التطوير","dependsOn":["analysis"],"durationDays":{"min":4,"max":7}}],"labor":[{"role":"Developer","payer":"factory","hours":{"min":10,"max":12,"certainty":"estimated"},"hourlyRate":{"amountPerHour":{"min":10,"max":15},"currency":"USD","certainty":"estimated","source":"سعر داخلي تقديري"}}],"aiUsage":[{"provider":"provider","model":"model","stage":"analysis","inputTokens":{"min":10000,"max":20000,"certainty":"estimated"},"outputTokens":{"min":1000,"max":2000,"certainty":"estimated"},"pricing":{"inputPerMillion":{"min":1,"max":2},"outputPerMillion":{"min":3,"max":4},"currency":"USD","certainty":"estimated","source":"تسعير المزود الموثق"}}],"infrastructure":[{"service":"Hosting","payer":"customer","quantity":{"min":1,"max":1,"certainty":"estimated"},"periods":{"min":1,"max":1,"certainty":"estimated"},"unitPrice":{"amount":{"min":5,"max":10},"currency":"USD","certainty":"estimated","source":"عرض استضافة موثق"}}],"contingency":{"percent":10,"rationale":"احتياط للمخاطر المحددة"},"risks":[],"assumptions":[]}`\\n\\n' +
      'أرسل إلغاء لإلغاء العملية. لن يُرسل التقدير إذا بقيت متطلبات أو أسعار ناقصة.'
    );
  } catch (error) {
    await ctx.answerCallbackQuery({ text: 'تعذر بدء إعداد التقدير.' });
    return ctx.reply('تعذر بدء إعداد التقدير. تحقق من حالة المشروع وموافقات المديرين ثم حاول مجدداً.');
  }
});

bot.callbackQuery(/^project:pipeline:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  }

  const projectId = Number(ctx.match[1]);
  await ctx.answerCallbackQuery({ text: 'جارٍ التحقق من الاعتمادات...' });

  try {
    const project = await getApprovedProjectForAnalysis(projectId);

    if (!project) {
      return ctx.reply('تعذر العثور على مشروع ذي مواصفات معتمدة.');
    }

    const authorization = await getProjectCustomerExecutionAuthorization({
      projectId, specVersion: project.spec_version, adminTelegramId: ctx.from.id
    });
    if (!authorization) {
      return ctx.reply('⛔ التنفيذ غير متاح: ننتظر موافقة العميل على التقدير ثم تفويضه المستقل ببدء التنفيذ.');
    }

    const result = await runProjectPipeline({
      project,
      adminTelegramId: ctx.from.id,
      capabilityAdapter: manualOperationsService?.capabilityAdapter || null,
      dispatchCapability: async ({ project: targetProject, capabilityKey }) => {
        if (capabilityKey !== 'product.store.browse_products' ||
            typeof manualOperationsService?.dispatch !== 'function') {
          throw new Error('The requested capability dispatcher is unavailable.');
        }
        return manualOperationsService.dispatch({
          clientTelegramUserId: String(targetProject.telegram_user_id || ''),
          projectId: String(targetProject.project_id || ''),
          actorTelegramUserId: String(ctx.from.id),
          productKey: 'store',
          action: 'browse_products',
          payload: {}
        });
      },
      onProgress: async (message) => {
        await ctx.reply('⚙️ ' + message);
      }
    });

    if (result.capabilityDispatchCompleted) {
      const dispatched = result.capabilityResults?.[0];
      const products = Array.isArray(dispatched?.result) ? dispatched.result : [];
      const productLines = products.slice(0, 15).map(item =>
        '• ' + String(item?.title || item?.productId || 'منتج').slice(0, 120)
      );
      return ctx.reply(
        '✅ تم تنفيذ قدرة عرض منتجات المتجر للمشروع #' + projectId +
        '\\nعدد المنتجات المعادة: ' + products.length +
        (productLines.length ? '\\n' + productLines.join('\\n') : '\\nلا توجد منتجات مطابقة حالياً.') +
        '\\n\\nلم يبدأ بناء مخصص ولم يتم النشر.'
      );
    }

    if (!result.completed) {
      return ctx.reply(
        '❌ توقف التنفيذ قبل النشر.\n' + result.summary
      );
    }

    const release = result.releaseCandidate;
    await ctx.reply(
      '✅ اكتمل البناء والاختبار للمشروع رقم ' + projectId +
      '\n' + result.summary +
      '\nرقم الإصدار: R' + release.release_version +
      '\nبصمة SHA-256: ' + release.artifact_sha256 +
      '\nحالة الإصدار: بانتظار موافقة العميل ثم المدير.\nلم يتم النشر.'
    );

    try {
      await ctx.api.sendMessage(
        release.customerTelegramId,
        '📦 إصدار جديد جاهز للمراجعة والتسليم' +
        '\nالمشروع: ' + (project.project_name || project.name) +
        '\nالإصدار: R' + release.release_version +
        '\nالمواصفات المعتمدة: v' + release.spec_version +
        '\nملخص المواصفات: ' + JSON.stringify(result.releaseReport.approvals.customerSpec.details).slice(0, 650) +
        '\nملخص التصميم: ' + result.releaseReport.design.summary.slice(0, 650) +
        '\nبصمة الإصدار: ' + release.artifact_sha256 +
        '\n\nملخص الاختبارات: ' + result.releaseReport.tests.summary.passed + '/' + result.releaseReport.tests.summary.tests + ' ناجحة' +
        '\nاختبارات القبول: ' + result.releaseReport.tests.acceptanceTests.length +
        '\nفحوصات ما قبل النشر غير المستوفاة: ' + result.releaseReport.risks.length +
        (result.releaseReport.risks.length
          ? '\n' + result.releaseReport.risks.map(item => '• ' + item.check + ': ' + item.details).join('\n').slice(0, 1200)
          : '') +
        '\n\nبموافقتك تؤكد قبولك لإصدار المواصفات والتصميم ونتيجة الاختبارات الموضحة أعلاه. موافقتك لا تعني النشر؛ إنها اعتماد للتسليم فقط.',
        { reply_markup: new InlineKeyboard()
          .text('✅ أوافق على الإصدار', 'project:release:customer:approved:' + release.id)
          .row()
          .text('❌ أرفض الإصدار', 'project:release:customer:rejected:' + release.id) }
      );
    } catch (deliveryError) {
      console.error('RELEASE CUSTOMER DELIVERY ERROR:', safeErrorSummary(deliveryError, 'Customer delivery failed'));
      await ctx.reply('⚠️ تم حفظ الإصدار، لكن تعذر إرسال طلب الموافقة إلى العميل عبر Telegram. لم يتم النشر.');
    }
  } catch (error) {
    console.error('PROJECT PIPELINE ERROR:', safeErrorSummary(error, 'Project pipeline failed'));
    await ctx.reply(
      '❌ تعذر إكمال التنفيذ. راجع سجل الإدارة وحاول لاحقاً.'
    );
  }
});


bot.callbackQuery(/^project:estimate:resend:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  try {
    const { deliverCustomerEstimate } = require('./project-customer-estimate-delivery');
    const saved = await getProjectCustomerEstimateForResend({
      estimateId: ctx.match[1], adminTelegramId: ctx.from.id
    });
    const rendered = '🧾 تقدير مشروع للمراجعة\nرقم التقدير: #' + saved.id +
      '\nنسخة المواصفات: v' + saved.spec_version + '\n\n' + renderCustomerProjectEstimate(saved.estimate) +
      '\n\nموافقتك هنا تعني قبول النطاق والتكلفة والمدة فقط، ولا تسمح ببدء التنفيذ.';
    const chunks = [];
    for (let i = 0; i < rendered.length; i += 3500) chunks.push(rendered.slice(i, i + 3500));
    const delivery = await deliverCustomerEstimate({
      estimateId: String(saved.id),
      estimateSha256: saved.estimate_sha256,
      customerTelegramId: String(saved.customer_telegram_id),
      chunks,
      sendMessage: (chatId, message, options) => ctx.api.sendMessage(chatId, message, options),
      finalReplyMarkup: new InlineKeyboard()
        .text('✅ أوافق على التقدير', 'project:estimate:customer:approved:' + saved.id)
        .row().text('❌ أرفض التقدير', 'project:estimate:customer:rejected:' + saved.id)
    });
    if (delivery.status !== 'delivered') {
      await ctx.answerCallbackQuery({ text: 'توقف الإرسال الآلي لحماية العميل من الرسائل المكررة.' });
      return ctx.reply('⚠️ لم يكتمل الإرسال الآلي. الأجزاء المؤكدة: ' + delivery.confirmed + '/' +
        delivery.total + '. الجزء الذي يحتاج مراجعة يدوياً: ' + (Number(delivery.blockedPart) + 1) +
        '. لم نعد إرسال أي جزء غير مؤكد.');
    }
    await ctx.answerCallbackQuery({ text: 'اكتمل تسليم التقدير المحفوظ.' });
    return ctx.reply('✅ اكتمل تسليم التقدير #' + saved.id + ' دون إعادة إرسال الأجزاء المؤكدة.');
  } catch (error) {
    console.error('CUSTOMER ESTIMATE RESEND ERROR:', safeErrorSummary(error, 'Customer estimate resend failed'));
    return ctx.answerCallbackQuery({ text: 'تعذرت إعادة الإرسال؛ التقدير قديم أو لم يعد بانتظار قرار العميل.' });
  }
});

bot.callbackQuery(/^project:estimate:customer:(approved|rejected):(\d+)$/, async (ctx) => {
  try {
    const decision = await decideProjectCustomerEstimate({
      estimateId: ctx.match[2], telegramUserId: ctx.from.id, decision: ctx.match[1]
    });
    await ctx.answerCallbackQuery({ text: decision.status === 'approved' ? 'تم تسجيل موافقتك على التقدير.' : 'تم تسجيل رفض التقدير.' });
    if (decision.status === 'approved') {
      await ctx.reply(
        '✅ وافقت على نطاق المشروع وتكلفته ومدته. هذه الموافقة لا تبدأ العمل. إذا كنت تريد بدء التنفيذ فعلياً، استخدم التفويض المستقل أدناه.',
        { reply_markup: new InlineKeyboard().text('🔐 أفوّض المصنع ببدء التنفيذ', 'project:estimate:authorize:' + decision.id) }
      );
      await ctx.api.sendMessage(adminId,
        '✅ وافق العميل على تقدير المشروع #' + decision.id + ' للمشروع #' + decision.project_id +
        '. ما زال التنفيذ محظوراً حتى يمنح العميل تفويض البدء بشكل مستقل.');
    } else {
      await ctx.reply('تم تسجيل رفض التقدير. لن يبدأ التنفيذ.');
      await ctx.api.sendMessage(adminId, '❌ رفض العميل التقدير #' + decision.id + ' للمشروع #' + decision.project_id + '.');
    }
  } catch (error) {
    await ctx.answerCallbackQuery({ text: 'تعذر تسجيل القرار؛ قد يكون التقدير قديماً أو لا يخص هذا الحساب.' });
  }
});

bot.callbackQuery(/^project:estimate:authorize:(\d+)$/, async (ctx) => {
  try {
    const authorization = await authorizeProjectExecution({ estimateId: ctx.match[1], telegramUserId: ctx.from.id });
    await ctx.answerCallbackQuery({ text: 'تم تسجيل تفويض بدء التنفيذ.' });
    await ctx.reply('🔐 تم تسجيل تفويضك المستقل ببدء التنفيذ. سيبدأ المصنع بعد التحقق من موافقات المديرين.');
    await ctx.api.sendMessage(
      adminId,
      '🔐 منح العميل تفويضاً صريحاً لبدء التنفيذ للمشروع #' + authorization.project_id +
      '، التقدير #' + authorization.id + '.',
      { reply_markup: new InlineKeyboard().text('🚀 بدء التنفيذ بعد التحقق', 'project:pipeline:' + authorization.project_id) }
    );
  } catch (error) {
    await ctx.answerCallbackQuery({ text: 'تعذر تسجيل التفويض؛ يجب أن يكون التقدير موافقاً عليه وحديثاً.' });
  }
});

bot.callbackQuery(/^project:release:customer:(approved|rejected):(\d+)$/, async (ctx) => {
  try {
    const decision = await decideRelease({
      releaseId: ctx.match[2],
      role: 'customer',
      telegramUserId: ctx.from.id,
      decision: ctx.match[1]
    });
    await ctx.answerCallbackQuery({
      text: decision.status === 'awaiting_manager' ? 'تم تسجيل موافقتك.' : 'تم تسجيل الرفض.'
    });
    await ctx.reply(
      decision.status === 'awaiting_manager'
        ? '✅ تم تسجيل موافقتك على تقرير الإصدار ونتيجة الاختبارات. ينتظر الآن اعتماد المدير. لم يتم النشر.'
        : 'تم تسجيل رفض الإصدار. سيقوم فريق المشروع بمراجعته.'
    );
    if (decision.status === 'awaiting_manager') {
      try {
        const approvedRelease = await getReleaseCandidate(decision.id, {
          role: 'customer', telegramUserId: ctx.from.id
        });
        await ctx.api.sendMessage(
          adminId,
          '📋 موافقة العميل وصلت للإصدار R' + decision.release_version +
          ' للمشروع #' + decision.project_id +
          '.\nالمواصفات: ' + JSON.stringify(approvedRelease.artifact.report.approvals.customerSpec.details).slice(0, 700) +
          '\nالاختبارات: ' + approvedRelease.artifact.report.tests.summary.passed + '/' +
            approvedRelease.artifact.report.tests.summary.tests +
          '\nالمخاطر: ' + approvedRelease.artifact.report.risks.length +
          '\nبصمة SHA-256: ' + approvedRelease.artifact_sha256 +
          '\nيمكنك مراجعة الإصدار واعتماده أو رفضه.',
          { reply_markup: new InlineKeyboard()
            .text('✅ اعتماد المدير', 'project:release:manager:approved:' + decision.id)
            .row()
            .text('❌ رفض الإصدار', 'project:release:manager:rejected:' + decision.id) }
        );
      } catch (notifyError) {
        console.error('RELEASE MANAGER NOTIFICATION ERROR:', safeErrorSummary(notifyError, 'Manager notification failed'));
      }
    } else {
      await ctx.api.sendMessage(adminId, '❌ رفض العميل الإصدار R' + decision.release_version + ' للمشروع #' + decision.project_id + '.');
    }
  } catch (error) {
    await ctx.answerCallbackQuery({ text: 'تعذر تنفيذ العملية. حاول لاحقاً.' });
  }
});

bot.callbackQuery(/^project:release:manager:(approved|rejected):(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  try {
    const current = await getReleaseCandidate(ctx.match[2], {
      role: 'manager', telegramUserId: ctx.from.id
    });
    if (!current) throw new Error('الإصدار غير موجود.');
    const decision = await decideRelease({
      releaseId: ctx.match[2],
      role: 'manager',
      telegramUserId: ctx.from.id,
      decision: ctx.match[1]
    });
    await ctx.answerCallbackQuery({
      text: decision.status === 'approved' ? 'اعتمد الإصدار.' : 'تم رفض الإصدار.'
    });
    await ctx.reply(
      (decision.status === 'approved' ? '✅ اكتمل اعتماد الإصدار ' : '❌ تم رفض الإصدار ') +
      'R' + decision.release_version + ' للمشروع #' + decision.project_id +
      '.\nحالة النشر: لم يتم النشر، ويتطلب النشر تصريحاً منفصلاً.' +
      (decision.status === 'approved' ? '\nيمكنك الآن إصدار تصريح نشر مستقل بعد مراجعة الإصدار.' : ''),
      decision.status === 'approved'
        ? { reply_markup: new InlineKeyboard().text('🔐 إصدار تصريح نشر منفصل', 'project:deploy-auth:authorize:' + decision.id) }
        : {}
    );
    try {
      await ctx.api.sendMessage(
        current.customer_telegram_id,
        (decision.status === 'approved'
          ? '✅ اعتمد المدير إصدارك R' + decision.release_version + '.'
          : '❌ رفض المدير إصدار R' + decision.release_version + '.') +
        '\nلم يتم تنفيذ أي نشر تلقائي.'
      );
    } catch (notifyError) {
      console.error('RELEASE CUSTOMER FINAL NOTIFICATION ERROR:', safeErrorSummary(notifyError, 'Customer notification failed'));
    }
  } catch (error) {
    await ctx.answerCallbackQuery({ text: 'تعذر تنفيذ العملية. حاول لاحقاً.' });
  }
});


bot.callbackQuery(/^project:deploy-auth:authorize:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  try {
    const authorization = await authorizeDeployment({
      releaseId: ctx.match[1],
      telegramUserId: ctx.from.id
    });
    await ctx.answerCallbackQuery({ text: 'تم إصدار تصريح النشر المستقل.' });
    await ctx.reply(
      '🔐 تصريح النشر رقم #' + authorization.id + ' أصبح معتمداً.\n' +
      'الإصدار: #' + authorization.release_id + '\n' +
      'بصمة التصريح SHA-256: ' + authorization.authorization_sha256 + '\n\n' +
      'تنبيه: هذا التصريح لا ينفّذ النشر تلقائياً. لم يتم الاتصال بـ Render أو تغيير الإنتاج.',
      {
        reply_markup: new InlineKeyboard().text(
          '📋 مراجعة متطلبات الجاهزية',
          'project:deploy:readiness:' + authorization.release_id
        )
      }
    );
  } catch (error) {
    await ctx.answerCallbackQuery({ text: 'تعذر تنفيذ العملية. حاول لاحقاً.' });
  }
});

bot.callbackQuery(/^project:deploy:readiness:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  try {
    const release = await getReleaseCandidate(ctx.match[1], {
      role: 'manager', telegramUserId: ctx.from.id
    });
    if (!release) throw new Error('الإصدار غير موجود.');

    const authorizationResult = await pool.query(
      `SELECT id, release_id, authorized_by, status, authorization_sha256, created_at
       FROM project_deployment_authorizations
       WHERE release_id = $1`,
      [ctx.match[1]]
    );
    const authorization = authorizationResult.rows[0] || null;
    const review = reviewDeploymentReadiness({ release, authorization });
    const message = formatDeploymentReadinessReview({ release, review });

    const keyboard = new InlineKeyboard();
    if (release.status === 'approved' &&
        review.artifactDigestValid &&
        review.authorizationDigestValid) {
      keyboard.text('🧪 تشغيل فحص Docker المعزول', 'project:deploy:preflight:' + release.id).row();
    }
    keyboard.text('🔄 تحديث المراجعة', 'project:deploy:readiness:' + release.id);

    await ctx.answerCallbackQuery({ text: 'اكتملت مراجعة المتطلبات.' });
    await ctx.reply(message, { reply_markup: keyboard });
  } catch (error) {
    console.error('DEPLOYMENT READINESS TELEGRAM REVIEW ERROR:', safeErrorSummary(error, 'Readiness review failed'));
    await ctx.answerCallbackQuery({ text: 'تعذر تنفيذ العملية. حاول لاحقاً.' });
  }
});

bot.callbackQuery(/^project:deploy:preflight:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  try {
    const release = await getReleaseCandidate(ctx.match[1], {
      role: 'manager', telegramUserId: ctx.from.id
    });
    if (!release) throw new Error('الإصدار غير موجود.');

    const authorizationResult = await pool.query(
      `SELECT id, release_id, authorized_by, status, authorization_sha256, created_at
       FROM project_deployment_authorizations
       WHERE release_id = $1`,
      [release.id]
    );
    const authorization = authorizationResult.rows[0] || null;
    const queued = await enqueueDeploymentPreflight({
      pool,
      release,
      authorization,
      requestedBy: ctx.from.id
    });
    const job = await getLatestDeploymentPreflightJob({
      pool,
      releaseId: release.id,
      projectId: release.project_id
    });

    await ctx.answerCallbackQuery({
      text: queued.created ? 'تمت إضافة الفحص إلى قائمة الانتظار.' : 'يوجد فحص سابق لهذا الإصدار.'
    });
    await ctx.reply(formatDeploymentPreflightJob(job, release), {
      reply_markup: new InlineKeyboard()
        .text('🔄 تحديث حالة الفحص', 'project:deploy:preflight-status:' + release.id)
        .row()
        .text('📋 مراجعة متطلبات الجاهزية', 'project:deploy:readiness:' + release.id)
    });
  } catch (error) {
    console.error('DEPLOYMENT PREFLIGHT QUEUE ERROR:', safeErrorSummary(error, 'Preflight queue failed'));
    await ctx.answerCallbackQuery({ text: 'تعذر تنفيذ العملية. حاول لاحقاً.' });
  }
});

bot.callbackQuery(/^project:deploy:preflight-status:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  try {
    const release = await getReleaseCandidate(ctx.match[1], {
      role: 'manager', telegramUserId: ctx.from.id
    });
    if (!release) throw new Error('الإصدار غير موجود.');
    const job = await getLatestDeploymentPreflightJob({
      pool,
      releaseId: release.id,
      projectId: release.project_id
    });
    await ctx.answerCallbackQuery({ text: 'تم تحديث حالة الفحص.' });
    await ctx.reply(formatDeploymentPreflightJob(job, release), {
      reply_markup: new InlineKeyboard()
        .text('🔄 تحديث حالة الفحص', 'project:deploy:preflight-status:' + release.id)
        .row()
        .text('📋 مراجعة متطلبات الجاهزية', 'project:deploy:readiness:' + release.id)
    });
  } catch (error) {
    console.error('DEPLOYMENT PREFLIGHT STATUS ERROR:', safeErrorSummary(error, 'Preflight status failed'));
    await ctx.answerCallbackQuery({ text: 'تعذر تنفيذ العملية. حاول لاحقاً.' });
  }
});

function settingsKeyboard() {
  return new InlineKeyboard()
    .text('🧠 Gemini', 'settings:gemini')
    .text('🗄️ قاعدة البيانات', 'settings:database')
    .row()
    .text('🔐 الأمان والتشفير', 'settings:security')
    .text('🤖 حالة البوتات', 'settings:services')
    .row()
    .text('🔄 تحديث المركز', 'settings:main');
}

async function showSettingsResult(ctx, message) {
  try {
    await ctx.editMessageText(message, {
      reply_markup: settingsKeyboard()
    });
  } catch (_) {
    await ctx.reply(message, {
      reply_markup: settingsKeyboard()
    });
  }
}

bot.callbackQuery(/^settings:(main|database|security|services|gemini|gemini:test)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  }

  const section = ctx.match[1];
  await ctx.answerCallbackQuery(
    section === 'gemini:test'
      ? { text: 'بدأ اختبار اتصال Gemini...' }
      : {}
  );

  if (section === 'main') {
    return showSettingsResult(
      ctx,
      '⚙️ مركز إعدادات BOSS BOT MASTER\nاختر القسم الذي تريد فحصه:'
    );
  }

  if (section === 'database') {
    try {
      const result = await pool.query('SELECT NOW() AS server_time');
      return showSettingsResult(
        ctx,
        '🗄️ فحص قاعدة البيانات\n\n' +
        'الحالة: ✅ الاتصال ناجح\n' +
        'الخادم: Neon PostgreSQL\n' +
        'وقت استجابة الخادم: ' +
        new Date(result.rows[0].server_time).toLocaleString('en-GB', { timeZone: 'UTC' }) +
        ' UTC'
      );
    } catch (error) {
      console.error('SETTINGS DATABASE CHECK:', safeErrorSummary(error, 'Database check failed'));
      return showSettingsResult(
        ctx,
        '🗄️ فحص قاعدة البيانات\n\n❌ تعذر الاتصال بقاعدة البيانات. راجع إعداد اتصال قاعدة البيانات وإعدادات الخدمة وسجلات التشغيل.'
      );
    }
  }

  if (section === 'security') {
    const encryptionReady = /^[0-9a-fA-F]{64}$/.test(
      env.BOTS_ENCRYPTION_KEY || ''
    );
    const adminReady = /^\d+$/.test(String(adminId || ''));

    return showSettingsResult(
      ctx,
      '🔐 فحص الأمان\n\n' +
      'معرّف المدير: ' + (adminReady ? '✅ مضبوط' : '❌ غير صالح') + '\n' +
      'مفتاح تشفير AES-256: ' + (encryptionReady ? '✅ التنسيق صحيح' : '❌ غير مضبوط أو تنسيقه غير صحيح') + '\n' +
      'حماية الرموز: AES-256-GCM\n' +
      'عرض المفاتيح السرية: ممنوع'
    );
  }

  if (section === 'services') {
    let runningCount = 0;
    try {
      runningCount = getRunningBotCount();
    } catch (_) {}

    return showSettingsResult(
      ctx,
      '🤖 حالة الخدمات\n\n' +
      'بوت المدير: ✅ يعمل (تم استقبال هذا الطلب)\n' +
      'بوتات العملاء العاملة: ' + runningCount + '\n' +
      'رمز بوت الاستقبال: ' +
      (env.INTAKE_BOT_TOKEN ? '✅ مضبوط' : '⚠️ غير مضبوط') + '\n' +
      'المنصة: Telegram فقط'
    );
  }

  if (section === 'gemini') {
    const configured = Boolean(env.GEMINI_API_KEY);
    const model = env.GEMINI_MODEL || env.GEMINI_FREE_MODEL || 'gemini-3.8-flash';

    const keyboard = new InlineKeyboard()
      .text('🧪 اختبار اتصال Gemini', 'settings:gemini:test')
      .row()
      .text('⬅️ العودة للإعدادات', 'settings:main');

    return ctx.editMessageText(
      '🧠 إعدادات Gemini\n\n' +
      'مفتاح API: ' + (configured ? '✅ موجود (مخفي)' : '❌ غير مضبوط') + '\n' +
      'النموذج: ' + model + '\n\n' +
      'يمكنك اختبار الاتصال الفعلي بالضغط على الزر.\n' +
      'لن يتم عرض المفتاح السري.',
      { reply_markup: keyboard }
    );
  }

  if (section === 'gemini:test') {
    if (!env.GEMINI_API_KEY) {
      return showSettingsResult(ctx, '❌ لا يوجد GEMINI_API_KEY مضبوط في إعدادات Render.');
    }

    await showSettingsResult(
      ctx,
      '🧠 اختبار Gemini\n\n⏳ جارٍ الاتصال بخدمة Google Gemini...\nقد يستغرق الاختبار حتى دقيقتين.'
    );

    try {
      const { GoogleGenAI } = await import('@google/genai');
      const ai = new GoogleGenAI({
        apiKey: env.GEMINI_API_KEY
      });
      const model = getGeminiModel();

      const response = await ai.interactions.create({
        model,
        input: 'Reply with OK.',
        system_instruction: 'You are a connectivity test. Reply briefly.'
      }, {
        timeout_ms: 120000
      });

      if (!response.output_text || !response.output_text.trim()) {
        throw new Error('Gemini returned an empty response');
      }

      return showSettingsResult(
        ctx,
        '🧠 اختبار Gemini\n\n✅ اتصال API ناجح واستلمنا رداً من النموذج.\nالنموذج: ' + model
      );
    } catch (error) {
      console.error('SETTINGS GEMINI TEST:', safeErrorSummary(error, 'Gemini connectivity test failed'));
      return showSettingsResult(
        ctx,
        '🧠 اختبار Gemini\n\n❌ فشل اختبار الاتصال. تحقق من المفتاح واسم النموذج وحالة الخدمة في إعدادات Render.'
      );
    }
  }
});

bot.on('message:text', async (ctx) => {
  if (!isAdmin(ctx)) {
    return ctx.reply('⛔ غير مصرح لك باستخدام لوحة الإدارة.');
  }

  const text = ctx.message.text;
  const userId = ctx.from.id;

  if (['🏠 الرئيسية', '/menu', '🤖 البوتات', '📁 المشاريع', '➕ إضافة بوت', '📊 الإحصائيات', '⚙️ الإعدادات', '🧠 المحركات'].includes(text)) {
    pendingCustomerEstimates.delete(userId);
  }
  const estimatePending = pendingCustomerEstimates.get(userId);
  if (estimatePending) {
    if (text === 'إلغاء' || text === 'الغاء') {
      pendingCustomerEstimates.delete(userId);
      return ctx.reply('تم إلغاء إعداد التقدير. لم يتم إرسال شيء للعميل.');
    }
    let estimateInputs;
    try {
      estimateInputs = JSON.parse(text);
      if (!estimateInputs || typeof estimateInputs !== 'object' || Array.isArray(estimateInputs)) throw new Error('invalid estimate object');
    } catch (_) {
      return ctx.reply('صيغة JSON غير صحيحة. أرسل كائناً صالحاً أو أرسل إلغاء.');
    }
    let savedEstimateId = null;
    try {
      const project = await getApprovedProjectForAnalysis(estimatePending.projectId);
      const analysisJob = await getLatestCompletedProjectAiJob({ projectId: estimatePending.projectId, jobType: 'analysis' });
      if (!project || Number(project.spec_version) !== estimatePending.specVersion ||
          !analysisJob || Number(analysisJob.spec_version) !== estimatePending.specVersion) {
        pendingCustomerEstimates.delete(userId);
        return ctx.reply('تغير إصدار المواصفات أو التحليل. أعد فتح إعداد التقدير من لوحة المشروع.');
      }
      const estimate = createCustomerProjectEstimateFromAnalysis({ analysis: analysisJob.analysis, estimateInputs });
      if (!estimate.customerApprovalAllowed) {
        return ctx.reply('لم يُرسل التقدير للعميل لأن مدخلاته غير مكتملة. صحح JSON وأعد إرساله.\n\n' + renderCustomerProjectEstimate(estimate));
      }
      const saved = await saveProjectCustomerEstimate({
        projectId: estimatePending.projectId, specVersion: estimatePending.specVersion,
        estimate, adminTelegramId: userId
      });
      savedEstimateId = String(saved.id);
      pendingCustomerEstimates.delete(userId);
      const rendered = '🧾 تقدير مشروع للمراجعة\nرقم التقدير: #' + saved.id +
        '\nنسخة المواصفات: v' + saved.spec_version + '\n\n' + renderCustomerProjectEstimate(estimate) +
        '\n\nموافقتك هنا تعني قبول النطاق والتكلفة والمدة فقط، ولا تسمح ببدء التنفيذ.';
      const chunks = [];
      for (let i = 0; i < rendered.length; i += 3500) chunks.push(rendered.slice(i, i + 3500));
      const { deliverCustomerEstimate } = require('./project-customer-estimate-delivery');
      const delivery = await deliverCustomerEstimate({
        estimateId: String(saved.id),
        estimateSha256: saved.estimate_sha256,
        customerTelegramId: String(estimatePending.customerTelegramId),
        chunks,
        sendMessage: (chatId, message, options) => ctx.api.sendMessage(chatId, message, options),
        finalReplyMarkup: new InlineKeyboard()
          .text('✅ أوافق على التقدير', 'project:estimate:customer:approved:' + saved.id)
          .row().text('❌ أرفض التقدير', 'project:estimate:customer:rejected:' + saved.id)
      });
      if (delivery.status !== 'delivered') {
        throw new Error('Customer estimate delivery paused for manual review: ' + delivery.status);
      }
      return ctx.reply('✅ تم حفظ التقدير #' + saved.id + ' وتسليم أجزائه. التنفيذ ما زال محظوراً حتى موافقة العميل وتفويضه المستقل.');
    } catch (error) {
      console.error('CUSTOMER ESTIMATE CREATE ERROR:', safeErrorSummary(error, 'Customer estimate creation failed'));
      if (savedEstimateId) {
        return ctx.reply(
          '⚠️ تم حفظ التقدير #' + savedEstimateId + ' لكن تعذر إرساله كاملاً. أعد إرسال النسخة المحفوظة دون إنشاء تقدير جديد.',
          { reply_markup: new InlineKeyboard().text('🔁 إعادة إرسال التقدير #' + savedEstimateId, 'project:estimate:resend:' + savedEstimateId) }
        );
      }
      return ctx.reply('تعذر إنشاء التقدير. بقيت جلسة الإدخال مفتوحة؛ راجع البيانات وحاول مجدداً.');
    }
  }

  const menuCommands = [
    '🏠 الرئيسية', '/menu',
    '🤖 البوتات', '📁 المشاريع',
    '➕ إضافة بوت', '📊 الإحصائيات',
    '⚙️ الإعدادات', '🧠 المحركات'
  ];

  // أزرار القائمة لها الأولوية دائماً على حالة الإضافة المعلقة.
  if (menuCommands.includes(text)) {
    pendingAdds.delete(userId);
    pendingCapabilityActions.delete(userId);
  } else {
    const capabilityPending = pendingCapabilityActions.get(userId);
    if (capabilityPending) {
      if (text === 'إلغاء' || text === 'الغاء') {
        pendingCapabilityActions.delete(userId);
        return ctx.reply('تم إلغاء الإدخال. بقي ملف القدرات مسودة دون اعتماد.');
      }
      if (capabilityPending.step === 'configuration') {
        let configuration;
        try {
          configuration = JSON.parse(text);
          if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration)) throw new Error('invalid object');
        } catch (_) {
          return ctx.reply('صيغة JSON غير صحيحة. أرسل كائناً مثل {"mode":"basic"} أو أرسل إلغاء.');
        }
        pendingCapabilityActions.delete(userId);
        try {
          await addCapability({
            profileId: capabilityPending.profileId,
            capabilityKey: capabilityPending.capabilityKey,
            capabilityVersion: capabilityPending.capabilityVersion,
            configuration,
            enabled: capabilityPending.enabled
          });
          return showCapabilityDraft(ctx, capabilityPending.profileId);
        } catch (error) {
          return ctx.reply('تعذر حفظ إعداد القدرة. حاول لاحقاً.');
        }
      }
      if (capabilityPending.step === 'rejection_reason') {
        pendingCapabilityActions.delete(userId);
        try {
          await rejectCapabilityProfile(capabilityPending.profileId, text.trim());
          return ctx.reply('تم رفض ملف القدرات وتسجيل سبب الرفض في سجل أحداث المشروع.');
        } catch (error) {
          return ctx.reply('تعذر رفض ملف القدرات. حاول لاحقاً.');
        }
      }
    }
    const pending = pendingAdds.get(userId);

    if (pending) {
      if (text === 'إلغاء' || text === 'الغاء') {
        pendingAdds.delete(userId);
        return ctx.reply('تم إلغاء الإضافة.', {
          reply_markup: menu()
        });
      }

      if (pending.step === 'name') {
        const name = text.trim();

        if (name.length < 2 || name.length > 80) {
          return ctx.reply('اكتب اسماً بين حرفين و80 حرفاً.');
        }

        pendingAdds.set(userId, { step: 'token', name });

        return ctx.reply(
          '🔐 أرسل Token البوت الآن برسالة واحدة.\n\n' +
          'سيحاول النظام حذف رسالة الرمز فور استلامها.\n' +
          'لا ترسل أي رمز إلا في المحادثة الخاصة مع بوت المدير.'
        );
      }

      if (pending.step === 'token') {
        const newToken = text.trim();

        try {
          await ctx.deleteMessage();
        } catch (_) {}

        if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(newToken)) {
          pendingAdds.delete(userId);
          return ctx.reply(
            '❌ صيغة Token غير صحيحة. ابدأ الإضافة من جديد.',
            { reply_markup: menu() }
          );
        }

        try {
          const candidate = new Bot(newToken, {
            client: { timeoutSeconds: 45 }
          });
          const me = await candidate.api.getMe();

          pendingAdds.set(userId, {
            step: 'project',
            name: pending.name,
            username: me.username || null,
            token: newToken
          });
          return showAddProjectChoices(ctx, 0);

          let runtimeMessage = '⚠️ تم تسجيله، لكن لم يبدأ التشغيل؛ راجع السعة أو سجل الأخطاء.';
          try {
            const state = await startBotById(saved.id);
            runtimeMessage = '🟢 ' + (state.status === 'running' ? 'يعمل الآن' : 'بدأ التشغيل وحالته: ' + state.status);
          } catch (runtimeError) {
            console.error('NEW CUSTOMER BOT START ERROR:', saved.id, safeErrorSummary(runtimeError, 'Customer bot startup failed'));
          }

          pendingAdds.delete(userId);

          return ctx.reply(
            `✅ تمت إضافة البوت بنجاح!\n\n` +
            `الاسم: ${saved.name}\n` +
            `الحساب: @${me.username}\n` +
            `رقم التسجيل: ${saved.id}\n` +
            `حالة التشغيل: ${runtimeMessage}\n\n` +
            'تم حفظ الرمز بصورة مشفرة.',
            { reply_markup: menu() }
          );
        } catch (err) {
          pendingAdds.delete(userId);

          if (err.code === '23505') {
            return ctx.reply('⚠️ هذا البوت مسجل مسبقاً.', {
              reply_markup: menu()
            });
          }

          if (err.error_code || err.description) {
            return ctx.reply(
              '❌ تعذر التحقق من Token. تأكد من صحته ومن BotFather، ثم أعد المحاولة.',
              { reply_markup: menu() }
            );
          }

          console.error('Bot registration failed:', safeErrorSummary(err, 'Bot registration failed'));

          return ctx.reply(
            '❌ تعذر حفظ البوت. تحقق من إعدادات التشفير وقاعدة البيانات.',
            { reply_markup: menu() }
          );
        }
      }
    }
  }

  // معالجة أزرار القائمة الرئيسية بعد إنهاء حالة الانتظار.
  if (text === '🧠 المحركات') return showProductEngines(ctx);
  if (text === '🧾 العمليات اليدوية') {
    return manualOperations ? manualOperations.showPending(ctx)
      : ctx.reply('خدمة العمليات اليدوية غير متصلة حالياً.');
  }

  if (text === '🏠 الرئيسية' || text === '/menu') {
    return ctx.reply('👑 القائمة الرئيسية', {
      reply_markup: menu()
    });
  }

  if (text === '🤖 البوتات') return showBots(ctx);
  if (text === '📁 المشاريع') return showProjects(ctx);

  if (text === '➕ إضافة بوت') {
    pendingAdds.set(userId, { step: 'name' });
    return ctx.reply(
      '➕ إضافة بوت جديد\n\n' +
      'أرسل اسم البوت الذي تريد تسجيله.\n\n' +
      'للإلغاء أرسل: إلغاء'
    );
  }

  if (text === '📊 الإحصائيات') return showStats(ctx);

  if (text === '⚙️ الإعدادات') {
    return ctx.reply(
      '⚙️ مركز إعدادات BOSS BOT MASTER\nاختر القسم الذي تريد فحصه:',
      { reply_markup: settingsKeyboard() }
    );
  }

  return ctx.reply('اختر أحد أزرار القائمة.', {
    reply_markup: menu()
  });
});

bot.callbackQuery(/^bot:add-project-page:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  const pending = pendingAdds.get(ctx.from.id);
  if (!pending || pending.step !== 'project' || !pending.token) {
    await ctx.answerCallbackQuery({ text: 'انتهت جلسة الإضافة.' });
    return ctx.reply('انتهت جلسة إضافة البوت. أعد العملية من قائمة الإدارة.', { reply_markup: menu() });
  }
  await ctx.answerCallbackQuery();
  return showAddProjectChoices(ctx, Number(ctx.match[1]));
});

bot.callbackQuery(/^bot:assign-page:(\d+):(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  await ctx.answerCallbackQuery();
  return showAssignProjectChoices(ctx, Number(ctx.match[1]), Number(ctx.match[2]));
});

bot.callbackQuery(/^bot:add-project:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  const userId = ctx.from.id;
  const pending = pendingAdds.get(userId);
  if (!pending || pending.step !== 'project' || !pending.token) {
    await ctx.answerCallbackQuery({ text: 'انتهت جلسة الإضافة. ابدأ من جديد.' });
    return ctx.reply('انتهت جلسة إضافة البوت. أعد العملية من قائمة الإدارة.', { reply_markup: menu() });
  }
  const projectId = Number(ctx.match[1]);
  await ctx.answerCallbackQuery({ text: 'جارٍ ربط البوت بالمشروع...' });
  try {
    const saved = await insertTelegramBot({
      name: pending.name, username: pending.username, token: pending.token, projectId
    });
    pendingAdds.delete(userId);
    let runtimeMessage = 'تم التسجيل والربط، لكن التشغيل تعذر؛ راجع حالة الإصدار والسعة.';
    try {
      const state = await startBotById(saved.id);
      runtimeMessage = state.status === 'running' ? 'يعمل الآن' : 'حالة التشغيل: ' + state.status;
    } catch (runtimeError) {
      console.error('NEW CUSTOMER BOT START ERROR:', saved.id, safeErrorSummary(runtimeError, 'Customer bot startup failed'));
    }
    return ctx.reply(
      'تم تسجيل البوت وربطه بالمشروع المعتمد.\n' +
      'الاسم: ' + saved.name + '\n' +
      'الحساب: @' + (saved.username || pending.username || 'غير معروف') + '\n' +
      'المشروع: #' + saved.project_id + '\n' +
      'رقم البوت: ' + saved.id + '\n' +
      'حالة التشغيل: ' + runtimeMessage + '\n' +
      'تم حفظ Token بصورة مشفرة.',
      { reply_markup: menu() }
    );
  } catch (error) {
    pendingAdds.delete(userId);
    console.error('BOT PROJECT ASSIGNMENT ERROR:', safeErrorSummary(error, 'Bot project assignment failed'));
    if (error.code === '23505') return ctx.reply('هذا البوت مسجل مسبقاً.', { reply_markup: menu() });
    return ctx.reply('تعذر تسجيل البوت. قد يكون المشروع فقد اعتماده أو تصريح تشغيله. لم يتم تجاوز شروط الملكية والاعتماد.', { reply_markup: menu() });
  }
});

bot.callbackQuery(/^bot:assign:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  const botId = Number(ctx.match[1]);
  await ctx.answerCallbackQuery({ text: 'جارٍ تحميل المشاريع المعتمدة...' });
  return showAssignProjectChoices(ctx, botId, 0);
});

bot.callbackQuery(/^bot:assign-project:(\d+):(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'غير مصرح لك.' });
  await ctx.answerCallbackQuery({ text: 'جارٍ التحقق من الملكية والاعتماد...' });
  try {
    const assigned = await assignTelegramBotToProject({
      botId: Number(ctx.match[1]), projectId: Number(ctx.match[2])
    });
    return ctx.reply('تم ربط البوت #' + assigned.id + ' بالمشروع #' + assigned.project_id +
      '. التشغيل لن يبدأ إلا بعد امتلاك العامل للـ lease والتحقق من التفويض.', { reply_markup: menu() });
  } catch (error) {
    console.error('BOT PROJECT ASSIGNMENT ERROR:', safeErrorSummary(error, 'Bot project assignment failed'));
    return ctx.reply('تعذر ربط البوت. تحقق من حالة المشروع وحاول لاحقاً.',
      { reply_markup: menu() });
  }
});

bot.catch((err) => {
  console.error('Telegram error:', safeErrorSummary(err, 'Telegram update failed'));
});


let shuttingDown = false;
let runtimeRecoveryPromise = null;
let runtimeRecoveryRequested = false;
let masterPollingPromise = null;
let stoppingForRecovery = false;

function recoveryDelay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function stopTelegramServicesForRecovery() {
  stoppingForRecovery = true;

  try {
    try {
      await stopIntakeBot();
    } catch (err) {
      console.error('RECOVERY INTAKE STOP ERROR:', safeErrorSummary(err, 'Intake bot stop failed'));
    }

    try {
      await bot.stop();
    } catch (err) {
      console.error('RECOVERY MASTER STOP ERROR:', safeErrorSummary(err, 'Master bot stop failed'));
    }

    const currentPolling = masterPollingPromise;
    if (currentPolling) {
      try {
        await currentPolling;
      } catch (err) {
        console.error('RECOVERY MASTER POLLING WAIT ERROR:', safeErrorSummary(err, 'Master polling wait failed'));
      }
    }

    if (!CUSTOMER_BOT_WORKER_MODE) {
      try {
        await stopBotRuntime();
      } catch (err) {
        console.error('RECOVERY CUSTOMER BOTS STOP ERROR:', safeErrorSummary(err, 'Customer bots stop failed'));
      }
    }
  } finally {
    stoppingForRecovery = false;
  }
}

let startupInProgress = false;

function startMasterPolling() {
  return new Promise((resolve, reject) => {
    let started = false;

    const polling = bot.start({
      onStart: (info) => {
        started = true;
        console.log('BOSS BOT MASTER يعمل: @' + info.username);
        resolve();
      }
    }).then(() => {
      if (!started) {
        reject(new Error('Master polling stopped before startup completed'));
      } else if (!shuttingDown && !stoppingForRecovery) {
        void recoverTelegramRuntime(new Error('Master polling stopped unexpectedly'));
      }
    }).catch((err) => {
      if (!started) {
        reject(err);
        return;
      }

      if (!shuttingDown && !stoppingForRecovery) {
        console.error('MASTER POLLING ERROR:', safeErrorSummary(err, 'Master polling failed'));
        void recoverTelegramRuntime(new Error('Master polling failed'));
      }
    }).finally(() => {
      if (masterPollingPromise === polling) {
        masterPollingPromise = null;
      }
    });

    masterPollingPromise = polling;
  });
}

async function runtimeLockIsSafe() {
  if (shuttingDown || runtimeRecoveryRequested) return false;

  const held = await isTelegramRuntimeLockHeld();

  return held && !shuttingDown && !runtimeRecoveryRequested;
}

async function startTelegramServices() {
  if (!(await runtimeLockIsSafe())) {
    throw new Error('Runtime lock lost before Telegram services startup');
  }

  if (!CUSTOMER_BOT_WORKER_MODE) {
    await startBotRuntime();
  } else {
    console.log('Customer bot runtime is external; manager will control bots through PostgreSQL commands.');
  }

  if (!(await runtimeLockIsSafe())) {
    throw new Error('Runtime lock lost after customer bots startup');
  }

  await startIntakeBot(
    async ({ text, extra }) => {
      await bot.api.sendMessage(adminId, text, extra);
    },
    (fatalError) => recoverTelegramRuntime(
      new Error('Intake bot polling failed')
    )
  );

  if (!(await runtimeLockIsSafe())) {
    throw new Error('Runtime lock lost after intake bot startup');
  }

  await startMasterPolling();

  if (!(await runtimeLockIsSafe())) {
    throw new Error('Runtime lock lost after master bot startup');
  }
}

async function recoverTelegramRuntime(err) {
  if (shuttingDown) return;
  runtimeRecoveryRequested = true;
  if (runtimeRecoveryPromise) return runtimeRecoveryPromise;

  console.error(
    'WARNING: Telegram polling/runtime failed. Stopping Telegram services and attempting safe recovery.',
    safeErrorSummary(err, 'Telegram runtime failed')
  );

  // During initial startup, the startup loop already owns recovery.
  if (startupInProgress) return;

  runtimeRecoveryPromise = (async () => {
    await stopTelegramServicesForRecovery();

    while (!shuttingDown) {
      try {
        const locked = await acquireTelegramRuntimeLock();

        if (!locked) {
          console.log('Runtime lock is held by another instance; retrying recovery in 5 seconds.');
          await recoveryDelay(5000);
          continue;
        }

        runtimeRecoveryRequested = false;

        if (!(await isTelegramRuntimeLockHeld())) {
          runtimeRecoveryRequested = true;
          await stopTelegramServicesForRecovery();
          await recoveryDelay(5000);
          continue;
        }

        const recoveredJobs = await recoverInterruptedProjectAiJobs();
        console.log('Recovered ' + recoveredJobs + ' interrupted AI job(s) after lock loss');

        await startTelegramServices();

        if (!(await runtimeLockIsSafe()) || runtimeRecoveryRequested) {
          throw new Error('Runtime lock was lost while restarting Telegram services');
        }

        process.emit('boss:runtime-ready');
        console.log('Telegram runtime recovered successfully without exiting the service.');
        return;
      } catch (recoveryError) {
        console.error('RUNTIME LOCK RECOVERY ATTEMPT FAILED:', safeErrorSummary(recoveryError, 'Runtime lock recovery failed'));
        runtimeRecoveryRequested = true;
        await stopTelegramServicesForRecovery();

        if (!shuttingDown) {
          await recoveryDelay(5000);
        }
      }
    }
  })().finally(() => {
    runtimeRecoveryPromise = null;
  });

  return runtimeRecoveryPromise;
}

async function start() {
  startupInProgress = true;
  setRuntimeLockFailureHandler(recoverTelegramRuntime);

  try {
    let databaseReady = false;

    while (!databaseReady && !shuttingDown) {
      try {
        await verifyDatabaseSchema();
        databaseReady = true;
      } catch (databaseError) {
        console.error('DATABASE INITIALIZATION FAILED; retrying in 10 seconds:', safeErrorSummary(databaseError, 'Database initialization failed'));
        await recoveryDelay(10000);
      }
    }

    if (shuttingDown) return;

    let locked = false;

    while (!locked && !shuttingDown) {
      runtimeRecoveryRequested = false;

      try {
        locked = await acquireTelegramRuntimeLock();
      } catch (lockError) {
        console.error('INITIAL RUNTIME LOCK ERROR:', safeErrorSummary(lockError, 'Runtime lock acquisition failed'));
        await recoveryDelay(5000);
        continue;
      }

      if (runtimeRecoveryRequested) {
        await stopTelegramServicesForRecovery();
        continue;
      }

      if (!locked) {
        console.log('نسخة أخرى تشغّل بوتات تلغرام؛ إعادة المحاولة بعد 5 ثوانٍ');
        await recoveryDelay(5000);
        continue;
      }

      try {
        if (!(await runtimeLockIsSafe())) {
          await stopTelegramServicesForRecovery();
          continue;
        }

        const recoveredJobs = await recoverInterruptedProjectAiJobs();
        console.log('Recovered ' + recoveredJobs + ' interrupted AI job(s)');

        await startTelegramServices();

        if (!(await runtimeLockIsSafe())) {
          await stopTelegramServicesForRecovery();
          continue;
        }

        startupInProgress = false;
        process.emit('boss:runtime-ready');
        console.log('اكتمل التشغيل الأولي لخدمات Telegram.');
        return;

      } catch (startupError) {
        await stopTelegramServicesForRecovery();

        const lockStillHeld = await isTelegramRuntimeLockHeld().catch(() => false);
        console.error(
          'TELEGRAM SERVICE STARTUP FAILED; retrying in 5 seconds:',
          safeErrorSummary(startupError, 'Telegram startup failed')
        );

        if (runtimeRecoveryRequested || !lockStillHeld) {
          runtimeRecoveryRequested = false;
        }

        await recoveryDelay(5000);
      }
    }

    if (shuttingDown) return;

  } finally {
    startupInProgress = false;

    // Close the narrow race where the lock is lost as startup is completing.
    if (runtimeRecoveryRequested && !shuttingDown && !runtimeRecoveryPromise) {
      void recoverTelegramRuntime(
        new Error('Runtime lock loss detected while startup was completing')
      );
    }
  }
}

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  process.emit('boss:runtime-stopping', signal);

  console.log('Shutting down Telegram runtime:', signal);

  try {
    await stopIntakeBot();
  } catch (err) {
    console.error('INTAKE BOT STOP ERROR:', safeErrorSummary(err, 'Intake bot stop failed'));
  }

  try {
    await bot.stop();
  } catch (err) {
    console.error('MASTER BOT STOP ERROR:', safeErrorSummary(err, 'Master bot stop failed'));
  }

  if (!CUSTOMER_BOT_WORKER_MODE) {
    try {
      await stopBotRuntime();
    } catch (err) {
      console.error('CUSTOMER BOTS STOP ERROR:', safeErrorSummary(err, 'Customer bots stop failed'));
    }
  }

  try {
    await releaseTelegramRuntimeLock();
  } catch (err) {
    console.error('RUNTIME LOCK RELEASE ERROR:', safeErrorSummary(err, 'Runtime lock release failed'));
  }

  try {
    await pool.end();
  } catch (err) {
    console.error('DATABASE SHUTDOWN ERROR:', safeErrorSummary(err, 'Database shutdown failed'));
  }

  process.exit(exitCode);
}

async function startRuntime() {
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));

  return start().catch(async (err) => {
    console.error(
      'فشل تشغيل قاعدة البيانات أو البوت:',
      safeErrorSummary(err, 'Telegram runtime startup failed')
    );

    await shutdown('STARTUP_ERROR', 1);
  });
}

async function createWebhookRuntime() {
  let stopped = false;
  await bot.init();
  return {
    handleUpdate(update) {
      if (stopped) throw new Error('Master webhook runtime is stopped');
      if (!update || typeof update !== 'object' || Array.isArray(update) ||
          !Number.isSafeInteger(update.update_id) || update.update_id < 0) {
        throw new TypeError('A valid Telegram update is required');
      }
      if (typeof bot.handleUpdate !== 'function') {
        throw new TypeError('The configured master bot does not support handleUpdate');
      }
      return bot.handleUpdate(update);
    },
    async stop() {
      stopped = true;
    }
  };
}

let webhookResourcesClosePromise = null;
async function closeWebhookResources() {
  if (!webhookResourcesClosePromise) {
    webhookResourcesClosePromise = (async () => {
      try {
        await releaseTelegramRuntimeLock();
      } finally {
        await pool.end();
      }
    })();
  }
  return webhookResourcesClosePromise;
}

return {
  bot, start: startRuntime, shutdown, createWebhookRuntime, closeWebhookResources,
  getCapabilityAdapter: () => manualOperationsService?.capabilityAdapter || null
};
}

module.exports = { createMasterRuntime };

if (require.main === module) {
  const runtime = createMasterRuntime();
  void runtime.start();
}
