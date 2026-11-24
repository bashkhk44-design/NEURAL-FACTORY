'use strict';

const MAX_QUESTIONS = 50;
const MAX_TEXT_LENGTH = 1000;

function validateGameRules(rules) {
  if (!rules || typeof rules !== 'object' || Array.isArray(rules) ||
      !Number.isInteger(rules.version) || rules.version < 1 ||
      !Array.isArray(rules.questions) || rules.questions.length < 1 ||
      rules.questions.length > MAX_QUESTIONS) {
    throw new TypeError('Game rules must include a positive version and 1-50 questions.');
  }
  const ids = new Set();
  const cleanQuestions = rules.questions.map((question) => {
    if (!question || typeof question !== 'object' || Array.isArray(question)) throw new TypeError('Each game question must be an object.');
    const id = String(question.id || '').trim();
    const prompt = String(question.prompt || '').trim();
    const answer = String(question.answer || '').trim();
    const options = question.options;
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || ids.has(id) ||
        !prompt || prompt.length > MAX_TEXT_LENGTH ||
        !answer || answer.length > MAX_TEXT_LENGTH ||
        !Array.isArray(options) || options.length < 2 || options.length > 8 ||
        options.some(option => typeof option !== 'string' || !option.trim() || option.length > 300)) {
      throw new TypeError('Game question fields are invalid or duplicated.');
    }
    ids.add(id);
    return Object.freeze({ id, prompt, answer, options: Object.freeze(options.map(option => option.trim())) });
  });
  return Object.freeze({ version: rules.version, questions: Object.freeze(cleanQuestions) });
}

function requireActorTelegramUserId(context) {
  const actorId = String(context?.actor?.telegramUserId || '');
  if (!/^\d+$/.test(actorId)) {
    throw new Error('A verified player Telegram identity is required.');
  }
  return actorId;
}

function publicQuestion(question) {
  return { id: question.id, prompt: question.prompt, options: [...question.options] };
}

function createGamesEngineHandler({ pool, now = () => new Date() }) {
  if (!pool || typeof pool.connect !== 'function' || typeof pool.query !== 'function') throw new TypeError('Games engine requires a PostgreSQL pool.');


  async function createGame({ payload, context }) {
    const title = String(payload.title || '').trim();
    const description = String(payload.description || '').trim();
    if (!title || title.length > 120 || description.length > 1000) throw new TypeError('Game title or description is invalid.');
    const rules = validateGameRules({ version: 1, questions: payload.questions });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(`
        INSERT INTO product_games (project_id, client_id, title, description, status, rules_version, rules)
        VALUES ($1, $2, $3, $4, 'draft', $5, $6::jsonb)
        RETURNING id, title, description, status, rules_version, created_at
      `, [context.project.id, context.tenant.clientId, title, description, rules.version, JSON.stringify(rules)]);
      await client.query(`
        INSERT INTO project_events (project_id, event_type, details)
        VALUES ($1, 'game.draft_created', jsonb_build_object('gameId', $2, 'rulesVersion', $3))
      `, [context.project.id, String(result.rows[0].id), rules.version]);
      await client.query('COMMIT');
      return result.rows[0];
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally { client.release(); }
  }

  async function updateGame({ payload, context }) {
    const gameId = String(payload.gameId || '');
    const title = String(payload.title || '').trim();
    const description = String(payload.description || '').trim();
    if (!/^\d+$/.test(gameId) || !title || title.length > 120 || description.length > 1000) throw new TypeError('Game ID, title, or description is invalid.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(`
        SELECT id, rules_version FROM product_games
        WHERE id = $1 AND project_id = $2 AND client_id = $3 AND status = 'draft'
        FOR UPDATE
      `, [gameId, context.project.id, context.tenant.clientId]);
      if (!current.rowCount) throw new Error('Editable draft was not found in this project.');
      const version = Number(current.rows[0].rules_version) + 1;
      const rules = validateGameRules({ version, questions: payload.questions });
      const updated = await client.query(`
        UPDATE product_games
        SET title = $4, description = $5, rules_version = $6, rules = $7::jsonb, updated_at = NOW()
        WHERE id = $1 AND project_id = $2 AND client_id = $3 AND status = 'draft'
        RETURNING id, title, description, status, rules_version, updated_at
      `, [gameId, context.project.id, context.tenant.clientId, title, description, version, JSON.stringify(rules)]);
      await client.query(`
        INSERT INTO project_events (project_id, event_type, details)
        VALUES ($1, 'game.draft_updated', jsonb_build_object('gameId', $2, 'rulesVersion', $3))
      `, [context.project.id, gameId, version]);
      await client.query('COMMIT');
      return updated.rows[0];
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally { client.release(); }
  }

  async function publishGame({ payload, context }) {
    const gameId = String(payload.gameId || '');
    if (!/^\d+$/.test(gameId)) throw new TypeError('A valid gameId is required.');
    const result = await pool.query(`
      UPDATE product_games SET status = 'published', updated_at = NOW()
      WHERE id = $1 AND project_id = $2 AND client_id = $3 AND status = 'draft'
      RETURNING id, title, status, rules_version, updated_at
    `, [gameId, context.project.id, context.tenant.clientId]);
    if (!result.rowCount) throw new Error('Only a draft belonging to this project can be published.');
    await pool.query(`
      INSERT INTO project_events (project_id, event_type, details)
      VALUES ($1, 'game.published', jsonb_build_object('gameId', $2, 'rulesVersion', $3))
    `, [context.project.id, gameId, result.rows[0].rules_version]);
    return result.rows[0];
  }

  async function archiveGame({ payload, context }) {
    const gameId = String(payload.gameId || '');
    if (!/^\d+$/.test(gameId)) throw new TypeError('A valid gameId is required.');
    const result = await pool.query(`
      UPDATE product_games SET status = 'archived', updated_at = NOW()
      WHERE id = $1 AND project_id = $2 AND client_id = $3 AND status = 'published'
      RETURNING id, title, status, rules_version
    `, [gameId, context.project.id, context.tenant.clientId]);
    if (!result.rowCount) throw new Error('Only a published game belonging to this project can be archived.');
    await pool.query(`
      INSERT INTO project_events (project_id, event_type, details)
      VALUES ($1, 'game.archived', jsonb_build_object('gameId', $2))
    `, [context.project.id, gameId]);
    return result.rows[0];
  }

  async function browseGames({ context }) {
    const result = await pool.query(`
      SELECT id, title, description, rules_version
      FROM product_games
      WHERE project_id = $1 AND client_id = $2 AND status = 'published'
      ORDER BY created_at DESC, id DESC
      LIMIT 50
    `, [context.project.id, context.tenant.clientId]);
    return { games: result.rows };
  }

  async function startGame({ payload, context }) {
    const gameId = String(payload.gameId || '');
    const requestId = String(payload.requestId || '');
    const playerTelegramUserId = requireActorTelegramUserId(context);
    if (!/^\d+$/.test(gameId) || !/^[a-zA-Z0-9_-]{8,100}$/.test(requestId)) throw new TypeError('A valid gameId and idempotency requestId are required.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const selected = await client.query(`
        SELECT id, rules_version, rules
        FROM product_games
        WHERE id = $1 AND project_id = $2 AND client_id = $3 AND status = 'published'
        FOR SHARE
      `, [gameId, context.project.id, context.tenant.clientId]);
      if (!selected.rowCount) throw new Error('Published game was not found in this project.');
      const rules = validateGameRules(selected.rows[0].rules);
      if (rules.version !== Number(selected.rows[0].rules_version)) throw new Error('Game rules version does not match the published record.');
      const inserted = await client.query(`
        INSERT INTO product_game_sessions
          (game_id, project_id, client_id, player_telegram_user_id, idempotency_key, rules_version, question_count, rules_snapshot)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
        ON CONFLICT (game_id, player_telegram_user_id, idempotency_key) DO NOTHING
        RETURNING id, status, score, rules_version, rules_snapshot
      `, [gameId, context.project.id, context.tenant.clientId, playerTelegramUserId, requestId, rules.version, rules.questions.length, JSON.stringify(rules)]);
      let session = inserted.rows[0];
      if (!session) {
        const existing = await client.query(`
          SELECT id, status, score, rules_version, rules_snapshot FROM product_game_sessions
          WHERE game_id = $1 AND player_telegram_user_id = $2 AND idempotency_key = $3
            AND project_id = $4 AND client_id = $5
        `, [gameId, playerTelegramUserId, requestId, context.project.id, context.tenant.clientId]);
        if (!existing.rowCount) throw new Error('Idempotent game session could not be recovered.');
        session = existing.rows[0];
      }
      const sessionRules = validateGameRules(session.rules_snapshot);
      await client.query('COMMIT');
      return {
        sessionId: String(session.id), status: session.status, score: Number(session.score),
        rulesVersion: Number(session.rules_version), questions: sessionRules.questions.map(publicQuestion)
      };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally { client.release(); }
  }

  async function submitAnswer({ payload, context }) {
    const sessionId = String(payload.sessionId || '');
    const questionId = String(payload.questionId || '');
    const answer = String(payload.answer || '').trim();
    const playerTelegramUserId = requireActorTelegramUserId(context);
    if (!/^\d+$/.test(sessionId) || !/^[a-zA-Z0-9_-]{1,64}$/.test(questionId) || !answer || answer.length > MAX_TEXT_LENGTH) {
      throw new TypeError('Session, question, or answer is invalid.');
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const selected = await client.query(`
        SELECT s.id, s.game_id, s.status, s.score, s.question_count, s.rules_version, s.rules_snapshot
        FROM product_game_sessions s
        WHERE s.id = $1 AND s.project_id = $2 AND s.client_id = $3 AND s.player_telegram_user_id = $4
        FOR UPDATE OF s
      `, [sessionId, context.project.id, context.tenant.clientId, playerTelegramUserId]);
      if (!selected.rowCount) throw new Error('Game session was not found for this player and project.');
      const session = selected.rows[0];
      if (session.status !== 'active') throw new Error('Game session is not active.');
      const rules = validateGameRules(session.rules_snapshot);
      if (rules.version !== Number(session.rules_version)) throw new Error('Game session rules version mismatch.');
      const question = rules.questions.find(item => item.id === questionId);
      if (!question) throw new Error('Question does not belong to this game version.');
      const isCorrect = answer.localeCompare(question.answer, undefined, { sensitivity: 'accent' }) === 0;
      const saved = await client.query(`
        INSERT INTO product_game_answers (session_id, question_id, submitted_answer, is_correct, points)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (session_id, question_id) DO NOTHING
        RETURNING is_correct, points
      `, [sessionId, questionId, answer, isCorrect, isCorrect ? 1 : 0]);
      let answerResult = saved.rows[0];
      if (!answerResult) {
        const previous = await client.query('SELECT is_correct, points FROM product_game_answers WHERE session_id = $1 AND question_id = $2', [sessionId, questionId]);
        if (!previous.rowCount) throw new Error('Previously submitted answer could not be recovered.');
        answerResult = previous.rows[0];
      } else if (Number(answerResult.points) > 0) {
        await client.query('UPDATE product_game_sessions SET score = score + $2 WHERE id = $1', [sessionId, Number(answerResult.points)]);
      }
      const progress = await client.query('SELECT COUNT(*)::int AS answered FROM product_game_answers WHERE session_id = $1', [sessionId]);
      const answered = Number(progress.rows[0]?.answered || 0);
      const completed = answered >= Number(session.question_count);
      const updated = await client.query(`
        UPDATE product_game_sessions
        SET status = CASE WHEN $2 THEN 'completed' ELSE status END,
            completed_at = CASE WHEN $2 THEN COALESCE(completed_at, $3) ELSE completed_at END
        WHERE id = $1 RETURNING score, status
      `, [sessionId, completed, now()]);
      await client.query(`
        INSERT INTO project_events (project_id, event_type, details)
        VALUES ($1, 'game.answer_submitted',
          jsonb_build_object('sessionId', $2, 'questionId', $3, 'correct', $4, 'rulesVersion', $5))
      `, [context.project.id, sessionId, questionId, answerResult.is_correct, session.rules_version]);
      await client.query('COMMIT');
      return { correct: Boolean(answerResult.is_correct), points: Number(answerResult.points), score: Number(updated.rows[0].score), status: updated.rows[0].status, answered, total: Number(session.question_count) };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally { client.release(); }
  }

  async function viewScore({ payload, context }) {
    const sessionId = String(payload.sessionId || '');
    if (!/^\d+$/.test(sessionId)) throw new TypeError('A valid sessionId is required.');
    const playerTelegramUserId = requireActorTelegramUserId(context);
    const result = await pool.query(`
      SELECT id, score, status, rules_version, question_count, started_at, completed_at
      FROM product_game_sessions
      WHERE id = $1 AND project_id = $2 AND client_id = $3 AND player_telegram_user_id = $4
    `, [sessionId, context.project.id, context.tenant.clientId, playerTelegramUserId]);
    if (!result.rowCount) throw new Error('Game session was not found for this player and project.');
    return result.rows[0];
  }

  async function viewLeaderboard({ context }) {
    const result = await pool.query(`
      SELECT player_telegram_user_id, MAX(score)::int AS score, COUNT(*)::int AS completed_games
      FROM product_game_sessions
      WHERE project_id = $1 AND client_id = $2 AND status = 'completed'
      GROUP BY player_telegram_user_id
      ORDER BY score DESC, completed_games DESC, player_telegram_user_id ASC
      LIMIT 20
    `, [context.project.id, context.tenant.clientId]);
    return { leaderboard: result.rows };
  }

  return async function handleGamesAction(input) {
    switch (input.action) {
      case 'create_game': return createGame(input);
      case 'update_game': return updateGame(input);
      case 'publish_game': return publishGame(input);
      case 'archive_game': return archiveGame(input);
      case 'browse_games': return browseGames(input);
      case 'start_game': return startGame(input);
      case 'submit_answer': return submitAnswer(input);
      case 'view_score': return viewScore(input);
      case 'view_leaderboard': return viewLeaderboard(input);
      default: throw new Error('Unsupported games engine action.');
    }
  };
}

module.exports = { MAX_QUESTIONS, validateGameRules, createGamesEngineHandler };
