import { workspace, id, positiveVersion, text, choice, object, params, pageQuery } from './route-schemas.mjs'

const messagesPath = `${workspace}/messages`
const messagePath = `${messagesPath}/:messageId`
const itemPath = `${workspace}/items/:itemId`
const messageParams = params('workspaceId', 'messageId')
const itemParams = params('workspaceId', 'itemId')
const disclosureParams = params('workspaceId', 'itemId', 'conversationId')
const version = { expectedVersion: positiveVersion }
const nullable = schema => ({ anyOf: [schema, { type: 'null' }] })
const time = text(1, 40)
const title = text(1, 120)
const todo = {
  action: text(1, 500),
  assignee: nullable(object({ displayName: text(1, 80), userId: nullable(id) }, ['displayName'])),
  dueAt: nullable(time),
}
const notification = { summary: text(1, 500), priority: nullable(choice('P0', 'P1', 'P2', 'P3')) }
const schedule = { startAt: time, endAt: nullable(time), summary: text(0, 500) }
const itemListQuery = object({
  ...pageQuery.properties,
  kind: choice('todo', 'notification', 'schedule'),
  state: choice('open', 'done', 'today', 'unread', 'read'),
  from: time,
  to: time,
  q: text(0, 100),
  source: choice('web', 'wecom', 'wechat'),
}, ['kind'])
const item = {
  oneOf: [
    object({ kind: choice('todo'), title, ...todo }, ['kind', 'title', 'action']),
    object({ kind: choice('notification'), title, ...notification }, ['kind', 'title', 'summary']),
    object({ kind: choice('schedule'), title, ...schedule }, ['kind', 'title', 'startAt']),
  ],
}
const reviewVersion = { ...version, expectedItemVersion: nullable(positiveVersion) }

export function registerInboxRoutes(route) {
  route('POST', messagesPath, {
    params: params('workspaceId'),
    body: object({ text: { type: 'string' }, occurredAt: nullable(time) }, ['text']),
  }, ({ messages }, { user }, request, reply) => {
    const receipt = messages.submit(user.id, request.params.workspaceId, request.headers['idempotency-key'], request.body)
    return reply.code(receipt.duplicate ? 200 : 201).send(receipt)
  })

  route('GET', messagesPath, {
    params: params('workspaceId'),
    querystring: object({
      ...pageQuery.properties,
      q: text(0, 100),
      source: choice('web', 'wecom', 'wechat'),
      state: choice('queued', 'extracting', 'review_required', 'settled'),
    }),
  }, ({ messages }, { user }, request) => messages.list(user.id, request.params.workspaceId, request.query))

  route('GET', `${workspace}/inbox-overview`, { params: params('workspaceId') }, ({ messages }, { user }, request) => (
    messages.overview(user.id, request.params.workspaceId)
  ))

  route('GET', messagePath, { params: messageParams }, ({ messages }, { user }, request) => {
    const { workspaceId, messageId } = request.params
    return messages.get(user.id, workspaceId, messageId)
  })
  route('GET', `${messagePath}/history`, { params: messageParams, querystring: pageQuery }, ({ messages }, { user }, request) => {
    const { workspaceId, messageId } = request.params
    return messages.history(user.id, workspaceId, messageId, request.query)
  })
  route('PATCH', `${messagePath}/visibility`, {
    params: messageParams,
    body: object({ ...version, visibility: choice('private', 'workspace') }, ['expectedVersion', 'visibility']),
  }, ({ messages }, { user }, request) => {
    const { workspaceId, messageId } = request.params
    return messages.changeVisibility(user.id, workspaceId, messageId, request.body)
  })
  route('POST', `${messagePath}/extraction-runs`, {
    params: messageParams,
    body: object(version, ['expectedVersion']),
  }, ({ messages }, { user }, request) => {
    const { workspaceId, messageId } = request.params
    return messages.retryExtraction(user.id, workspaceId, messageId, request.headers['idempotency-key'], request.body)
  })
  route('POST', `${messagePath}/reviews`, {
    params: messageParams,
    body: {
      oneOf: [
        object({ ...reviewVersion, decision: choice('manual'), item }, ['expectedVersion', 'decision', 'item']),
        object({ ...reviewVersion, decision: choice('apply_candidate'), candidateId: id }, ['expectedVersion', 'decision', 'candidateId']),
      ],
    },
  }, ({ items }, { user }, request, reply) => {
    const { workspaceId, messageId } = request.params
    const result = items.review(user.id, workspaceId, messageId, request.headers['idempotency-key'], request.body)
    return reply.code(result.statusCode).send(result.view)
  })

  route('GET', `${workspace}/items`, {
    params: params('workspaceId'),
    querystring: itemListQuery,
  }, ({ items }, { user }, request) => items.list(user.id, request.params.workspaceId, request.query))

  route('GET', `${workspace}/group-disclosures`, {
    params: params('workspaceId'), querystring: pageQuery,
  }, ({ disclosures }, { user }, request) => disclosures.listGroupDisclosures(
    user.id, request.params.workspaceId, request.query,
  ))

  route('GET', itemPath, { params: itemParams }, ({ items }, { user }, request) => {
    const { workspaceId, itemId } = request.params
    return items.get(user.id, workspaceId, itemId)
  })
  route('PATCH', itemPath, {
    params: itemParams,
    body: object({
      ...version, changes: { ...object({ title, ...todo, ...notification, ...schedule }), minProperties: 1 },
    }, ['expectedVersion', 'changes']),
  }, ({ items }, { user }, request) => {
    const { workspaceId, itemId } = request.params
    return items.change(user.id, workspaceId, itemId, request.body)
  })
  route('PUT', `${itemPath}/completion`, {
    params: itemParams,
    body: object({ ...version, state: choice('open', 'done') }, ['expectedVersion', 'state']),
  }, ({ items }, { user }, request) => {
    const { workspaceId, itemId } = request.params
    return items.complete(user.id, workspaceId, itemId, request.body)
  })
  route('PUT', `${itemPath}/reading`, {
    params: itemParams,
    body: object({ read: { type: 'boolean' } }, ['read']),
  }, ({ items }, { user }, request) => {
    const { workspaceId, itemId } = request.params
    return items.markReading(user.id, workspaceId, itemId, request.body)
  })

  route('GET', `${itemPath}/disclosures`, {
    params: itemParams, querystring: pageQuery,
  }, ({ disclosures }, { user }, request) => {
    const { workspaceId, itemId } = request.params
    return disclosures.list(user.id, workspaceId, itemId, request.query)
  })
  route('PUT', `${itemPath}/disclosures/:conversationId`, {
    params: disclosureParams,
    body: {
      oneOf: [
        object({ state: choice('approved'), expectedVersion: nullable(positiveVersion), contentVersion: positiveVersion, summary: text(1, 200) },
          ['state', 'expectedVersion', 'contentVersion', 'summary']),
        object({ state: choice('revoked'), expectedVersion: positiveVersion }, ['state', 'expectedVersion']),
      ],
    },
  }, ({ disclosures }, { user }, request, reply) => {
    const { workspaceId, itemId, conversationId } = request.params
    const { view, created } = disclosures.put(user.id, workspaceId, itemId, conversationId, request.body)
    return reply.code(created ? 201 : 200).send(view)
  })
}
