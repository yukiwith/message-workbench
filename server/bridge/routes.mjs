import { isUtf8 } from 'node:buffer'
import { ApiError } from '../access/problem.mjs'
import { choice, id, object, params, positiveVersion, text } from '../access/route-schemas.mjs'

const prefix = '/bridge/v1'
const noQuery = object({})
const timestamp = text(20, 29)
const providerId = text(1, 256)
const capability = choice('unverified', 'available', 'conditional', 'unavailable')
const capabilities = object({
  intake: capability,
  query: capability,
  reply: capability,
  group: capability,
  media: capability,
  proactive: capability,
})
const bindingReport = {
  ...object({
    authorizationVersion: positiveVersion,
    state: choice('awaiting_credentials', 'provider_conflict', 'connecting', 'online', 'offline'),
    providerAccountId: providerId,
    gatewayVersion: text(1, 128),
    pluginVersion: text(1, 128),
    capabilities,
  }, ['authorizationVersion', 'state']),
  allOf: [{
    if: { properties: { state: { const: 'online' } }, required: ['state'] },
    then: { required: ['providerAccountId', 'gatewayVersion', 'pluginVersion', 'capabilities'] },
  }],
}
const bindingProof = object({
  authorizationVersion: positiveVersion,
  providerAccountId: providerId,
  providerSenderId: providerId,
  providerConversationId: providerId,
  providerMessageId: providerId,
  challengeCode: { type: 'string', pattern: '^WB-[A-Za-z0-9_-]{10,16}$' },
}, ['authorizationVersion', 'providerAccountId', 'providerSenderId', 'providerConversationId', 'providerMessageId', 'challengeCode'])
const conversationReference = object({
  providerConversationId: providerId,
  type: choice('direct', 'group'),
  displayName: text(1, 80),
  verifiedAt: timestamp,
}, ['providerConversationId', 'type', 'displayName', 'verifiedAt'])
const senderReference = object({
  providerSenderId: providerId,
  displayName: text(1, 80),
  verifiedAt: timestamp,
}, ['providerSenderId', 'displayName', 'verifiedAt'])
const stateReport = object({
  authorizationVersion: positiveVersion,
  gatewayVersion: text(1, 128),
  pluginVersion: text(1, 128),
  providerAccountId: providerId,
  observedState: choice('bound', 'online', 'offline', 'expired', 'revocation_confirmed'),
  capabilities,
  conversations: { type: 'array', maxItems: 50, items: conversationReference },
  senders: { type: 'array', maxItems: 50, items: senderReference },
}, ['authorizationVersion', 'gatewayVersion', 'pluginVersion', 'providerAccountId', 'observedState', 'capabilities'])
const inboundEvent = {
  ...object({
    version: { type: 'integer', const: 1 },
    connectionId: id,
    authorizationVersion: positiveVersion,
    providerAccountId: providerId,
    providerConversationId: providerId,
    providerMessageId: providerId,
    providerSenderId: providerId,
    conversationType: choice('direct', 'group'),
    mentionsBot: { type: 'boolean' },
    occurredAt: { anyOf: [timestamp, { type: 'null' }] },
    sourceWindowVerified: { type: 'boolean' },
    text: { type: 'string' },
    attachmentState: choice('none', 'unavailable'),
    replyContextRef: text(1, 256),
    replyContextExpiresAt: timestamp,
  }, [
    'version', 'connectionId', 'authorizationVersion', 'providerAccountId', 'providerConversationId',
    'providerMessageId', 'providerSenderId', 'conversationType', 'mentionsBot', 'occurredAt',
    'sourceWindowVerified', 'text',
  ]),
  allOf: [
    { if: { required: ['replyContextRef'] }, then: { required: ['replyContextExpiresAt'] } },
    { if: { required: ['replyContextExpiresAt'] }, then: { required: ['replyContextRef'] } },
  ],
}
const attemptId = {
  type: 'string',
  pattern: '^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$',
}
const consumeBody = object({ authorizationVersion: positiveVersion, attemptId }, ['authorizationVersion', 'attemptId'])
const attemptParams = object({ deliveryId: id, attemptId }, ['deliveryId', 'attemptId'])
const receiptBody = object({
  outcome: choice('accepted', 'not_sent', 'failed', 'unknown'),
  observedAt: timestamp,
  providerReceiptRef: text(1, 256),
  reasonCode: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$' },
}, ['outcome', 'observedAt'])

function invalidInput(detail = '请求字段或格式不符合接口约定。') {
  throw new ApiError(422, 'INVALID_INPUT', detail)
}

function invalidJson() {
  throw new ApiError(400, 'INVALID_JSON', '请求体不是有效的 JSON。')
}

function unsupportedMediaType() {
  throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', '请求须使用 application/json。')
}

function readyBridge(getBridge) {
  const bridge = getBridge()
  if (!bridge) {
    throw new ApiError(503, 'MAINTENANCE', '请在启动终端检查本机数据库状态。', { retryable: true })
  }
  return bridge
}

function checkRequestBodyHeaders(request, hasJsonBody) {
  if (hasJsonBody) {
    const contentType = request.headers['content-type']
    if (typeof contentType !== 'string'
        || contentType.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      unsupportedMediaType()
    }
    return
  }

  const contentLength = Number(request.headers['content-length'])
  if (contentLength > 0 || request.headers['transfer-encoding'] !== undefined) {
    invalidInput('此接口无需请求体。')
  }
}

function parseBridgeJson(parser, request, rawBody) {
  if (!Buffer.isBuffer(rawBody) || !isUtf8(rawBody)) return Promise.reject(new Error('invalid json'))

  return new Promise((resolve, reject) => {
    parser(request, rawBody, (error, parsed) => {
      if (error) reject(error)
      else resolve(parsed)
    })
  })
}

export function registerBridgeRoutes(app, getBridge) {
  app.register(async bridge => {
    bridge.decorateRequest('bridge', null)
    bridge.decorateRequest('bridgeCredential', null)
    bridge.removeContentTypeParser('application/json')
    bridge.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => {
      done(null, body)
    })
    const parseJson = bridge.getDefaultJsonParser('error', 'error')

    function route(method, path, schema, handler) {
      const hasJsonBody = Boolean(schema.body)
      bridge.route({
        method,
        url: prefix + path,
        exposeHeadRoute: method === 'GET' ? false : undefined,
        schema: { querystring: noQuery, ...schema },
        onRequest: async request => {
          request.bridge = readyBridge(getBridge)
          checkRequestBodyHeaders(request, hasJsonBody)
        },
        preValidation: async request => {
          const rawBody = hasJsonBody && Buffer.isBuffer(request.body)
            ? request.body
            : Buffer.alloc(0)
          request.bridgeCredential = request.bridge.authenticate(request, rawBody)
          if (hasJsonBody) {
            try {
              request.body = await parseBridgeJson(parseJson, request, rawBody)
            } catch {
              invalidJson()
            }
          }
        },
        handler(request, reply) {
          return handler(request.bridge, request.bridgeCredential, request, reply)
        },
      })
    }

    route('GET', '/connections/:connectionId/state', {
      params: params('connectionId'),
    }, (service, credential, request) => service.getState(credential, request.params.connectionId))

    route('PUT', '/connections/:connectionId/state', {
      params: params('connectionId'),
      body: stateReport,
    }, (service, credential, request) => service.reportState(
      credential,
      request.params.connectionId,
      request.body,
    ))

    route('GET', '/connections/:connectionId/wecom-binding', {
      params: params('connectionId'),
    }, (service, credential, request) => service.getWecomBinding(credential, request.params.connectionId))

    route('PUT', '/connections/:connectionId/wecom-binding', {
      params: params('connectionId'),
      body: bindingReport,
    }, (service, credential, request) => service.reportWecomBinding(
      credential, request.params.connectionId, request.body,
    ))

    route('POST', '/connections/:connectionId/wecom-binding/proof', {
      params: params('connectionId'),
      body: bindingProof,
    }, (service, credential, request) => service.verifyWecomBindingProof(
      credential, request.params.connectionId, request.body,
    ))

    route('POST', '/events', { body: inboundEvent }, (service, credential, request, reply) => {
      const { statusCode, view } = service.ingest(credential, request.body)
      return reply.code(statusCode).send(view)
    })

    route('POST', '/deliveries/:deliveryId/consume', {
      params: params('deliveryId'),
      body: consumeBody,
    }, (service, credential, request) => {
      const body = { ...request.body, attemptId: request.body.attemptId.toLowerCase() }
      return service.consume(credential, request.params.deliveryId, body)
    })

    route('GET', '/deliveries/:deliveryId/attempts/:attemptId', {
      params: attemptParams,
    }, (service, credential, request) => service.getAttempt(
      credential,
      request.params.deliveryId,
      request.params.attemptId.toLowerCase(),
    ))

    route('PUT', '/deliveries/:deliveryId/attempts/:attemptId/receipt', {
      params: attemptParams,
      body: receiptBody,
    }, (service, credential, request) => service.recordReceipt(
      credential,
      request.params.deliveryId,
      request.params.attemptId.toLowerCase(),
      request.body,
    ))
  })
}
