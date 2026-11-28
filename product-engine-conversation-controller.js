'use strict';

const crypto = require('node:crypto');
const { createTelegramCorrelationId, isCorrelationId } = require('./lib/telegram-correlation-id');
const {
  getConversationActionSchema,
  validateConversationAnswer,
  validateConversationServerValues,
  buildActionPayload
} = require('./product-engine-conversation-schemas');

const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
function safeScope(scope) {
  if (!scope || typeof scope !== 'object' ||
      !/^\d+$/.test(String(scope.botId || '')) ||
      !/^\d+$/.test(String(scope.telegramUserId || ''))) {
    throw new TypeError('A verified customer bot and Telegram user scope is required');
  }
  return Object.freeze({
    botId: String(scope.botId),
    telegramUserId: String(scope.telegramUserId),
    ...(scope.projectId == null ? {} : { projectId: String(scope.projectId) }),
    ...(scope.clientId == null ? {} : { clientId: String(scope.clientId) })
  });
}

function assertTelegramUpdate(updateId, updatePayload) {
  if (!/^\d{1,20}$/.test(String(updateId ?? '')) ||
      !updatePayload || typeof updatePayload !== 'object' || Array.isArray(updatePayload) ||
      !Number.isSafeInteger(updatePayload.update_id) || updatePayload.update_id < 0 ||
      String(updatePayload.update_id) !== String(updateId)) {
    throw new TypeError('A verified Telegram update with a matching update ID is required');
  }
}

function resolveCorrelationId(scope, updateId, supplied) {
  const expected = createTelegramCorrelationId({ botId: scope.botId, updateId });
  if (supplied !== undefined && supplied !== expected) {
    throw new TypeError('Telegram correlationId does not match the verified update identity');
  }
  if (!isCorrelationId(expected)) throw new TypeError('Telegram correlationId is invalid');
  return expected;
}

function stateOf(session) {
  const state = session?.state;
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new TypeError('Conversation session state is invalid');
  }
  return state;
}

function nextField(schema, answers, confirmed = false) {
  return schema.fields.find(field => {
    if (field.source === 'confirmation') return !confirmed;
    return field.source === 'user' && !Object.prototype.hasOwnProperty.call(answers, field.name);
  }) || null;
}

function persistedStepKey(fieldName) {
  if (typeof fieldName !== 'string' || !fieldName) throw new TypeError('Conversation field name is invalid');
  return fieldName.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
}

function promptFor(schema, field) {
  if (!field) return Object.freeze({ type: 'ready_to_dispatch' });
  if (field.source === 'confirmation') {
    return Object.freeze({
      type: 'confirmation',
      field: field.name,
      action: schema.action,
      productKey: schema.productKey
    });
  }
  return Object.freeze({
    type: 'question',
    field: field.name,
    valueType: field.type,
    required: field.required !== false,
    ...(field.values ? { choices: field.values.slice() } : {}),
    ...(field.min != null ? { min: field.min } : {}),
    ...(field.max != null ? { max: field.max } : {}),
    ...(field.minItems != null ? { minItems: field.minItems } : {}),
    ...(field.maxItems != null ? { maxItems: field.maxItems } : {})
  });
}

function createDispatchOutboxEvent(schema, state, {
  createIdempotencyKey,
  createDedupeKey
}) {
  const idempotencyKey = schema.fields.some(field => field.source === 'server_generated')
    ? createIdempotencyKey() : null;
  const payload = buildActionPayload({
    productKey: schema.productKey,
    action: schema.action,
    answers: state.answers || {},
    serverValues: state.serverValues || {},
    idempotencyKey,
    confirmed: state.confirmed === true
  });
  const correlationId = state.correlationId;
  if (!isCorrelationId(correlationId)) throw new TypeError('A verified conversation correlationId is required');
  return {
    type: 'product_engine.dispatch',
    dedupeKey: createDedupeKey(),
    payload: { productKey: schema.productKey, action: schema.action, payload, correlationId }
  };
}

function createProductEngineConversationController({
  repository,
  resolveServerValues = async () => ({}),
  clock = () => Date.now(),
  sessionTtlMs = DEFAULT_SESSION_TTL_MS,
  createIdempotencyKey = () => crypto.randomUUID(),
  createDedupeKey = () => crypto.randomUUID()
} = {}) {
  if (!repository || typeof repository.createSessionFromUpdate !== 'function' ||
      typeof repository.transitionFromUpdate !== 'function' ||
      typeof repository.getSession !== 'function') {
    throw new TypeError('A durable product-engine conversation repository is required');
  }
  if (typeof resolveServerValues !== 'function') {
    throw new TypeError('A trusted server-value resolver is required');
  }
  if (typeof clock !== 'function' || !Number.isSafeInteger(sessionTtlMs) ||
      sessionTtlMs < 60_000 || sessionTtlMs > 7 * 24 * 60 * 60 * 1000) {
    throw new RangeError('Conversation clock or session TTL is invalid');
  }

  async function resolveValidatedServerValues({ scope, schema, answers, serverContext = {} } = {}) {
    const values = await resolveServerValues({
      scope,
      schema,
      answers: Object.freeze({ ...(answers || {}) }),
      serverContext
    });
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      throw new TypeError('Trusted server-value resolver must return an object');
    }
    return validateConversationServerValues(schema, values);
  }

  function getSchema(productKey, action, allowContextual) {
    const schema = getConversationActionSchema(productKey, action);
    if (!schema) throw new Error('Unknown product-engine customer action');
    if (schema.visibility !== 'menu' && !allowContextual) {
      throw new Error('Contextual actions cannot be started from the customer action menu');
    }
    return schema;
  }

  async function start({
    scope: scopeInput, productKey, action, updateId, updatePayload, correlationId: suppliedCorrelationId,
    serverContext = {}, allowContextual = false
  } = {}) {
    const scope = safeScope(scopeInput);
    assertTelegramUpdate(updateId, updatePayload);
    const correlationId = resolveCorrelationId(scope, updateId, suppliedCorrelationId);
    const schema = getSchema(productKey, action, allowContextual);
    const validatedServerValues = await resolveValidatedServerValues({
      scope, schema, answers: {}, serverContext
    });
    const initialState = {
      productKey: schema.productKey,
      action: schema.action,
      correlationId,
      answers: {},
      serverValues: validatedServerValues,
      confirmed: false
    };
    const field = nextField(schema, initialState.answers, false);
    const completedAtStart = !field;
    const outboxEvent = completedAtStart
      ? createDispatchOutboxEvent(schema, initialState, { createIdempotencyKey, createDedupeKey })
      : null;
    const created = await repository.createSessionFromUpdate({
      scope,
      flowKey: 'product_engine',
      stepKey: completedAtStart ? 'completed' : persistedStepKey(field.name),
      state: initialState,
      status: completedAtStart ? 'completed' : 'active',
      expiresAt: new Date(clock() + sessionTtlMs).toISOString(),
      updateId,
      updatePayload,
      outboxEvent
    });
    if (created?.duplicate) {
      const duplicateSession = created.session;
      if (duplicateSession?.status === 'completed') {
        return Object.freeze({
          duplicate: true, created: false, session: duplicateSession,
          prompt: Object.freeze({ type: 'submitted' })
        });
      }
      if (duplicateSession) {
        const duplicateState = stateOf(duplicateSession);
        if (duplicateState.productKey !== schema.productKey || duplicateState.action !== schema.action) {
          return Object.freeze({ duplicate: true, created: false, session: duplicateSession, prompt: null });
        }
        const pending = nextField(schema, duplicateState.answers || {}, duplicateState.confirmed === true);
        return Object.freeze({
          duplicate: true, created: false, session: duplicateSession,
          prompt: pending ? promptFor(schema, pending) : Object.freeze({ type: 'in_progress' })
        });
      }
      return Object.freeze({ duplicate: true, created: false, prompt: null });
    }
    const session = created?.session;
    if (!session) throw new Error('Conversation session could not be created');
    const persisted = stateOf(session);
    if (persisted.productKey !== schema.productKey || persisted.action !== schema.action) {
      throw new Error('Another active customer conversation already exists');
    }
    if (created.created === true && completedAtStart) {
      return Object.freeze({
        created: true,
        duplicate: false,
        session,
        outboxId: created.outboxId,
        prompt: Object.freeze({ type: 'submitted' })
      });
    }
    const currentField = nextField(schema, persisted.answers || {}, persisted.confirmed === true);
    return Object.freeze({
      created: created.created === true,
      duplicate: false,
      session,
      prompt: currentField ? promptFor(schema, currentField) : Object.freeze({ type: 'in_progress' })
    });
  }

  async function complete({ scope, schema, session, state, updateId, updatePayload }) {
    // Re-resolve every server-owned reference immediately before dispatch.
    // The prior values are hints for the trusted resolver to re-check against
    // current tenant ownership and record state; they are never trusted as proof.
    const currentServerValues = await resolveValidatedServerValues({
      scope,
      schema,
      answers: state.answers || {},
      serverContext: Object.freeze({
        phase: 'before_dispatch',
        previousServerValues: state.serverValues || {}
      })
    });
    if (JSON.stringify(currentServerValues) !== JSON.stringify(state.serverValues || {})) {
      throw new Error('A selected server reference changed or is no longer valid; restart the customer request');
    }
    const dispatchState = { ...state, serverValues: currentServerValues };
    const outboxEvent = createDispatchOutboxEvent(schema, dispatchState, {
      createIdempotencyKey, createDedupeKey
    });
    const result = await repository.transitionFromUpdate({
      scope,
      sessionId: String(session.id),
      expectedVersion: Number(session.version),
      updateId,
      updatePayload,
      flowKey: 'product_engine',
      stepKey: 'completed',
      state: {
        productKey: schema.productKey,
        action: schema.action,
        correlationId: state.correlationId,
        answers: state.answers || {},
        serverValues: state.serverValues || {},
        confirmed: state.confirmed === true
      },
      status: 'completed',
      expiresAt: new Date(clock() + sessionTtlMs).toISOString(),
      outboxEvent
    });
    const duplicatePrompt = result.duplicate
      ? (result.session?.status === 'completed'
        ? Object.freeze({ type: 'submitted' })
        : result.session?.status === 'active' ? Object.freeze({ type: 'in_progress' }) : null)
      : Object.freeze({ type: 'submitted' });
    return Object.freeze({
      ...result,
      prompt: result.conflict ? null : duplicatePrompt
    });
  }

  async function applyUpdate({
    scope: scopeInput, updateId, updatePayload, correlationId: suppliedCorrelationId, value, confirm = false
  } = {}) {
    const scope = safeScope(scopeInput);
    assertTelegramUpdate(updateId, updatePayload);
    const correlationId = resolveCorrelationId(scope, updateId, suppliedCorrelationId);
    const session = await repository.getSession(scope);
    if (!session) throw new Error('There is no active customer conversation');
    if (session.status !== 'active') {
      const replay = await repository.transitionFromUpdate({
        scope,
        sessionId: String(session.id),
        expectedVersion: Number(session.version),
        updateId,
        updatePayload,
        flowKey: 'product_engine',
        stepKey: String(session.step_key || 'completed'),
        state: stateOf(session),
        status: session.status,
        expiresAt: new Date(session.expires_at || clock() + sessionTtlMs).toISOString()
      });
      if (replay.duplicate) {
        return Object.freeze({
          ...replay,
          prompt: session.status === 'completed' ? Object.freeze({ type: 'submitted' }) : null
        });
      }
      throw new Error('There is no active customer conversation');
    }
    const state = stateOf(session);
    const schema = getSchema(state.productKey, state.action, true);
    const current = nextField(schema, state.answers || {}, state.confirmed === true);
    if (!current) throw new Error('Conversation has no pending question');
    const answers = { ...(state.answers || {}) };
    let confirmed = state.confirmed === true;

    if (current.source === 'confirmation') {
      if (confirm !== true) throw new Error('Explicit customer confirmation is required');
      confirmed = true;
    } else {
      if (confirm) throw new Error('Confirmation cannot replace a requested field answer');
      if ((value === undefined || value === null || value === '') && current.required === false) {
        // Persist the skip so the controller advances without inventing a value.
        answers[current.name] = null;
      } else {
        answers[current.name] = validateConversationAnswer(schema, current.name, value);
      }
    }

    const next = nextField(schema, answers, confirmed);
    const nextState = {
      productKey: schema.productKey,
      action: schema.action,
      correlationId,
      answers,
      serverValues: state.serverValues || {},
      confirmed
    };
    if (!next) {
      return complete({
        scope, schema, session, state: nextState, updateId, updatePayload
      });
    }

    const result = await repository.transitionFromUpdate({
      scope,
      sessionId: String(session.id),
      expectedVersion: Number(session.version),
      updateId,
      updatePayload,
      flowKey: 'product_engine',
      stepKey: persistedStepKey(next.name),
      state: nextState,
      status: 'active',
      expiresAt: new Date(clock() + sessionTtlMs).toISOString()
    });
    if (result.duplicate) {
      const duplicateSession = result.session || await repository.getSession(scope);
      if (duplicateSession?.status === 'completed') {
        return Object.freeze({ ...result, prompt: Object.freeze({ type: 'submitted' }) });
      }
      if (duplicateSession?.status === 'active') {
        const duplicateState = stateOf(duplicateSession);
        const pending = nextField(schema, duplicateState.answers || {}, duplicateState.confirmed === true);
        return Object.freeze({
          ...result,
          prompt: pending ? promptFor(schema, pending) : Object.freeze({ type: 'in_progress' })
        });
      }
      return Object.freeze({ ...result, prompt: null });
    }
    return Object.freeze({
      ...result,
      prompt: result.conflict ? null : promptFor(schema, next)
    });
  }

  async function answer(input = {}) {
    return applyUpdate(input);
  }

  async function confirm(input = {}) {
    return applyUpdate({ ...input, confirm: true });
  }

  async function cancel({ scope: scopeInput, updateId, updatePayload, correlationId: suppliedCorrelationId } = {}) {
    const scope = safeScope(scopeInput);
    assertTelegramUpdate(updateId, updatePayload);
    const correlationId = resolveCorrelationId(scope, updateId, suppliedCorrelationId);
    const session = await repository.getSession(scope);
    if (!session || session.status !== 'active') return Object.freeze({ conflict: 'no_active_session' });
    const state = stateOf(session);
    const result = await repository.transitionFromUpdate({
      scope,
      sessionId: String(session.id),
      expectedVersion: Number(session.version),
      updateId,
      updatePayload,
      flowKey: 'product_engine',
      stepKey: 'cancelled',
      state: {
        productKey: state.productKey,
        action: state.action,
        correlationId,
        answers: state.answers || {},
        serverValues: state.serverValues || {},
        confirmed: false
      },
      status: 'cancelled',
      expiresAt: new Date(clock() + sessionTtlMs).toISOString()
    });
    return Object.freeze({ ...result, prompt: null });
  }

  return Object.freeze({ start, answer, confirm, cancel });
}

module.exports = { createProductEngineConversationController };
