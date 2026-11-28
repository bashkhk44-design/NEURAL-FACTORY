'use strict';

const { createProductEngineService } = require('./product-engine-service');
const { createTelegramProductEngineDispatcher } = require('./product-engine-telegram');
const { createTelegramPrivilegedProductEngineDispatcher } = require('./product-engine-telegram-privileged');
const { createProductEngineTelegramAuthorizers } = require('./product-engine-telegram-authorizers');
const { createProjectStaffRepository } = require('./project-staff-repository');
const { createProductEngineConversationRepository } = require('./product-engine-conversation-repository');
const { createProductEngineConversationController } = require('./product-engine-conversation-controller');
const { createProductEngineConversationOutboxWorker } = require('./product-engine-conversation-outbox-worker');
const { createProductEngineResultNotificationRepository } = require('./product-engine-result-notification-repository');
const { createProductEngineResultNotificationWorker } = require('./product-engine-result-notification-worker');
const { createTelegramResultNotificationSender } = require('./product-engine-result-notification-sender');
const { formatProductEngineResultNotification } = require('./product-engine-result-notification-format');

function createConversationOutboxDispatch(service) {
  if (!service || typeof service.dispatch !== 'function') {
    throw new TypeError('A product-engine service with dispatch() is required');
  }
  return async ({ clientTelegramUserId, actorTelegramUserId, projectId, botId, productKey, action, payload, correlationId }) => {
    for (const [name, value] of Object.entries({
      clientTelegramUserId, actorTelegramUserId, projectId, botId
    })) {
      if (!/^\d{1,20}$/.test(String(value ?? ''))) {
        throw new TypeError('Trusted conversation dispatch ' + name + ' is invalid');
      }
    }
    if (typeof correlationId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(correlationId)) {
      throw new TypeError('Trusted conversation correlationId is invalid');
    }
    return service.dispatch({
      correlationId,
      clientTelegramUserId: String(clientTelegramUserId),
      actorTelegramUserId: String(actorTelegramUserId),
      projectId: String(projectId),
      botId: String(botId),
      productKey,
      action,
      payload
    });
  };
}

/**
 * Compose the shared engine service, customer/master dispatchers, and durable
 * conversation infrastructure. This factory does not register Telegram
 * handlers or start background work; the host must attach handlers and manage
 * the returned outbox worker within its own supervised lifecycle.
 */
function createProductEngineTelegramRuntime({
  pool,
  adminId,
  adapters = {},
  localProviders = null,
  allowLocalSimulation = false,
  clock = () => Date.now(),
  resolveConversationServerValues = async () => ({}),
  decryptBotToken = null
} = {}) {
  if (!pool || typeof pool.query !== 'function' ||
      typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool with query/connect is required.');
  }
  if (typeof resolveConversationServerValues !== 'function') {
    throw new TypeError('A trusted conversation server-value resolver is required');
  }

  const ownerAuthorizers = createProductEngineTelegramAuthorizers({ adminId });
  const staffRepository = createProjectStaffRepository({
    pool, authorizeOwner: ownerAuthorizers.authorizeOwner, clock
  });
  const authorizers = createProductEngineTelegramAuthorizers({ adminId, staffRepository });
  const service = createProductEngineService({
    pool,
    adapters,
    localProviders,
    allowLocalSimulation,
    authorizeOwner: authorizers.authorizeOwner,
    authorizeStaff: authorizers.authorizeStaff,
    clock
  });
  const createCustomerDispatcher = ({ projectId, botId, clientTelegramUserId } = {}) =>
    createTelegramProductEngineDispatcher({ service, projectId, botId, clientTelegramUserId });
  const privileged = createTelegramPrivilegedProductEngineDispatcher({
    service,
    pool,
    authorizeActor: authorizers.authorizeActor
  });

  const conversationRepository = createProductEngineConversationRepository({ pool });
  const conversations = createProductEngineConversationController({
    repository: conversationRepository,
    resolveServerValues: resolveConversationServerValues,
    clock
  });
  const dispatchConversationEvent = createConversationOutboxDispatch(service);
  const createConversationOutboxWorker = ({ workerId, ...workerOptions } = {}) =>
    createProductEngineConversationOutboxWorker({
      repository: conversationRepository,
      dispatch: dispatchConversationEvent,
      workerId,
      formatResultNotification: formatProductEngineResultNotification,
      ...workerOptions
    });

  const resultNotificationRepository = createProductEngineResultNotificationRepository({ pool });
  const createResultNotificationWorker = ({ workerId, ...workerOptions } = {}) => {
    if (typeof decryptBotToken !== 'function') {
      throw new TypeError('A trusted bot-token decryptor is required for result notifications');
    }
    const deliver = createTelegramResultNotificationSender({
      repository: resultNotificationRepository,
      decryptToken: decryptBotToken
    });
    return createProductEngineResultNotificationWorker({
      repository: resultNotificationRepository,
      deliver,
      workerId,
      ...workerOptions
    });
  };

  return Object.freeze({
    service,
    createCustomerDispatcher,
    privileged,
    conversations,
    conversationRepository,
    createConversationOutboxWorker,
    resultNotificationRepository,
    createResultNotificationWorker,
    staffRepository,
    productKeys: service.productKeys
  });
}

module.exports = {
  createConversationOutboxDispatch,
  createProductEngineTelegramRuntime
};
