import { workspacePermissions } from './permissions.mjs'
import { ApiError } from './problem.mjs'
import { registerConversationRoutes } from './conversation-routes.mjs'
import { registerInboxRoutes } from './inbox-routes.mjs'
import { registerDataRoutes } from './data-routes.mjs'
import { workspace, id, positiveVersion, text, choice, object, params, pageQuery } from './route-schemas.mjs'

const prefix = '/api/v1'
const noQuery = object({})

function readyAccess(getAccess) {
  const access = getAccess()
  if (!access) throw new ApiError(503, 'MAINTENANCE', '请在启动终端检查本机数据库状态。', { retryable: true })
  return access
}

function sessionView({ user, csrfToken, expiresAt }) {
  return { user, csrfToken, expiresAt }
}

export function registerAccessRoutes(app, getAccess) {
  function route(method, path, schema, handler, anonymous = false) {
    app.route({
      method,
      url: prefix + path,
      schema: { querystring: noQuery, ...schema },
      onRequest: async request => {
        readyAccess(getAccess)
        if (schema.body && request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', '请求须使用 application/json。')
        }
        if (!schema.body && (Number(request.headers['content-length']) > 0 || request.headers['transfer-encoding'])) {
          throw new ApiError(422, 'INVALID_INPUT', '此接口无需请求体。')
        }
      },
      handler(request, reply) {
        const access = readyAccess(getAccess)
        const session = anonymous ? null : access.sessions.authenticate(request.headers.cookie, {
          csrfRequired: method !== 'GET',
          csrfToken: request.headers['x-workbench-csrf'],
        })
        return handler(access, session, request, reply)
      },
    })
  }

  route('POST', '/session', {
    body: object({ username: text(3, 64), password: text(1, 128) }, ['username', 'password']),
  }, async ({ sessions }, _session, request, reply) => {
    const { view, setCookie } = await sessions.login({ ...request.body, cookie: request.headers.cookie })
    return reply.header('Set-Cookie', setCookie).send(view)
  }, true)

  route('GET', '/session', {}, (_access, session) => sessionView(session))
  route('DELETE', '/session', {}, ({ sessions }, session, _request, reply) => {
    return reply.header('Set-Cookie', sessions.logout(session)).code(204).send()
  })

  route('GET', '/account/preferences', {}, ({ userPreferences }, { user }) => userPreferences.get(user.id))
  route('PATCH', '/account/preferences', {
    body: object({
      appearance: { type: 'object' },
      workspaceId: id,
      importIfMissing: { type: 'boolean' },
    }),
  }, ({ userPreferences }, { user }, request) => userPreferences.patch(user.id, request.body))

  route('GET', '/workspaces', { querystring: pageQuery }, ({ workspaces }, { user }, request) => {
    return workspaces.list(user.id, request.query)
  })
  route('POST', '/workspaces', { body: object({ name: text(1, 40), timeZone: text(1, 128) }, ['name']) },
    ({ workspaces }, { user }, request, reply) => {
      const { view, replayed } = workspaces.create(user.id, request.headers['idempotency-key'], request.body)
      return reply.code(replayed ? 200 : 201).send(view)
    })
  route('GET', workspace, { params: params('workspaceId') }, ({ workspaces }, { user }, request) => {
    return workspaces.get(user.id, request.params.workspaceId)
  })
  route('PATCH', workspace, {
    params: params('workspaceId'),
    body: {
      ...object({ expectedVersion: positiveVersion, name: text(1, 40), timeZone: text(1, 128) }, ['expectedVersion']),
      minProperties: 2,
    },
  }, ({ workspaces }, { user }, request) => workspaces.change(user.id, request.params.workspaceId, request.body))

  route('GET', `${workspace}/members`, { params: params('workspaceId'), querystring: pageQuery },
    ({ workspaces }, { user }, request) => workspaces.listMembers(user.id, request.params.workspaceId, request.query))
  route('PUT', `${workspace}/members/:userId`, {
    params: params('workspaceId', 'userId'),
    body: object({
      expectedVersion: { anyOf: [positiveVersion, { type: 'null' }] },
      role: choice('admin', 'member'),
      status: choice('active', 'disabled'),
      permissions: { type: 'array', uniqueItems: true, maxItems: workspacePermissions.length, items: choice(...workspacePermissions) },
    }, ['expectedVersion', 'role', 'status', 'permissions']),
  }, ({ workspaces }, { user }, request, reply) => {
    const { workspaceId, userId } = request.params
    const { view, created } = workspaces.putMember(user.id, workspaceId, userId, request.body)
    return reply.code(created ? 201 : 200).send(view)
  })

  route('GET', `${workspace}/connections`, { params: params('workspaceId'), querystring: pageQuery },
    ({ connections }, { user }, request) => connections.list(user.id, request.params.workspaceId, request.query))
  route('POST', `${workspace}/connections`, {
    params: params('workspaceId'),
    body: object({ channel: choice('wecom', 'wechat'), label: text(1, 40) }, ['channel', 'label']),
  }, ({ connections }, { user }, request, reply) => {
    const { workspaceId } = request.params
    const { view, replayed } = connections.create(user.id, workspaceId, request.headers['idempotency-key'], request.body)
    return reply.code(replayed ? 200 : 201).send(view)
  })
  route('PATCH', `${workspace}/connections/:connectionId`, {
    params: params('workspaceId', 'connectionId'),
    body: object({
      expectedVersion: positiveVersion,
      action: choice('enable', 'disable', 'revoke'),
      retainLocalConfiguration: { type: 'boolean' },
    }, ['expectedVersion', 'action']),
  }, ({ connections }, { user }, request, reply) => {
    const { workspaceId, connectionId } = request.params
    const { view, statusCode } = connections.change(user.id, workspaceId, connectionId, request.body)
    if (statusCode === 202) reply.header('Location', `${prefix}/workspaces/${workspaceId}/operations/${view.operationId}`)
    return reply.code(statusCode).send(view)
  })
  route('GET', `${workspace}/connections/:connectionId/readiness`, {
    params: params('workspaceId', 'connectionId'),
  }, ({ connections, wecomBindings }, { user }, request) => {
    const { workspaceId, connectionId } = request.params
    const readiness = connections.readiness(user.id, workspaceId, connectionId)
    if (readiness.connection.channel === 'wecom') {
      return wecomBindings.enrollmentReadiness(user.id, workspaceId, readiness)
    }
    return readiness
  })
  route('GET', `${workspace}/connections/:connectionId/wecom-binding`, {
    params: params('workspaceId', 'connectionId'),
  }, ({ wecomBindings }, { user }, request) => wecomBindings.get(
    user.id, request.params.workspaceId, request.params.connectionId,
  ))
  route('POST', `${workspace}/connections/:connectionId/wecom-binding`, {
    params: params('workspaceId', 'connectionId'),
    body: object({ expectedVersion: positiveVersion }, ['expectedVersion']),
  }, ({ wecomBindings }, { user }, request) => wecomBindings.start(
    user.id, request.params.workspaceId, request.params.connectionId, request.body,
  ))
  route('POST', `${workspace}/connections/:connectionId/wecom-binding/credentials`, {
    params: params('workspaceId', 'connectionId'),
    body: object({
      expectedVersion: positiveVersion,
      botId: text(1, 256),
      secret: text(1, 4096),
    }, ['expectedVersion', 'botId', 'secret']),
  }, ({ wecomBindings }, { user }, request) => wecomBindings.saveCredentials(
    user.id, request.params.workspaceId, request.params.connectionId, request.body,
  ))
  route('POST', `${workspace}/connections/:connectionId/wecom-binding/authorize`, {
    params: params('workspaceId', 'connectionId'),
    body: object({ expectedVersion: positiveVersion }, ['expectedVersion']),
  }, ({ wecomBindings }, { user }, request) => wecomBindings.authorize(
    user.id, request.params.workspaceId, request.params.connectionId, request.body,
  ))

  route('GET', `${workspace}/operations/:operationId`, { params: params('workspaceId', 'operationId') },
    ({ connections, data }, { user }, request, reply) => {
      const { workspaceId, operationId } = request.params
      const dataOperation = data.getOperation(user.id, workspaceId, operationId)
      if (dataOperation) {
        if (dataOperation.state === 'queued' || dataOperation.state === 'running') reply.header('Retry-After', 2)
        return dataOperation
      }
      const view = connections.getRevocation(user.id, workspaceId, operationId)
      if (view.state === 'queued' || view.state === 'running') reply.header('Retry-After', 2)
      return view
    })

  route('GET', `${workspace}/channel-incidents`, {
    params: params('workspaceId'),
    querystring: object({ ...pageQuery.properties, connectionId: id, status: choice('open', 'resolved') }),
  }, ({ channelIncidents }, { user }, request) => channelIncidents.list(user.id, request.params.workspaceId, request.query))

  route('PATCH', `${workspace}/channel-incidents/:incidentId`, {
    params: params('workspaceId', 'incidentId'),
    body: object({ expectedVersion: positiveVersion, status: choice('resolved'), resolution: text(1, 250) },
      ['expectedVersion', 'status', 'resolution']),
  }, ({ channelIncidents }, { user }, request) => channelIncidents.resolve(
    user.id, request.params.workspaceId, request.params.incidentId, request.body,
  ))

  registerConversationRoutes(route)
  registerInboxRoutes(route)
  registerDataRoutes(route)
}
