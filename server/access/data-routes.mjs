import { workspace, choice, object, params, positiveVersion, text } from './route-schemas.mjs'

const prefix = '/api/v1'
const workspaceParams = params('workspaceId')
const operationParams = params('workspaceId', 'operationId')
const confirmationPurpose = choice('data_export', 'data_purge')
const messageParams = params('workspaceId', 'messageId')
const deleteMessageBody = object({
  expectedVersion: positiveVersion,
  expectedItemVersion: { anyOf: [positiveVersion, { type: 'null' }] },
}, ['expectedVersion', 'expectedItemVersion'])

function operationHeaders(reply, workspaceId, view) {
  reply.header('Location', `${prefix}/workspaces/${workspaceId}/operations/${view.id}`)
  if (view.state === 'queued' || view.state === 'running') reply.header('Retry-After', 2)
}

export function registerDataRoutes(route) {
  route('DELETE', `${workspace}/messages/:messageId`, {
    params: messageParams,
    body: deleteMessageBody,
  }, ({ data }, { user }, request, reply) => {
    const { workspaceId, messageId } = request.params
    data.deleteMessage(user.id, workspaceId, messageId, request.body)
    return reply.code(204).send()
  })

  route('POST', '/session/reauth', {
    body: object({
      workspaceId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' },
      purpose: confirmationPurpose,
      password: text(1, 128),
    }, ['workspaceId', 'purpose', 'password']),
  }, async ({ data, sessions }, session, request) => {
    const { workspaceId, purpose, password } = request.body
    data.requirePermission(session.user.id, workspaceId)
    return sessions.reauthenticate(session, password, () => data.confirm(session, workspaceId, purpose))
  })

  route('POST', `${workspace}/data-exports`, {
    params: workspaceParams,
    body: object({ format: choice('json') }, ['format']),
  }, ({ data }, session, request, reply) => {
    const { workspaceId } = request.params
    const { view, replayed } = data.createOperation(
      session, workspaceId, 'data_export', request.headers['idempotency-key'],
      request.headers['x-workbench-confirmation'], request.body,
    )
    operationHeaders(reply, workspaceId, view)
    return reply.code(replayed ? 200 : 202).send(view)
  })

  route('GET', `${workspace}/data-exports/:operationId/download`, {
    params: operationParams,
  }, ({ data }, { user }, request, reply) => {
    const body = data.download(user.id, request.params.workspaceId, request.params.operationId)
    return reply
      .type('application/json; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="message-workbench-export.json"')
      .send(body)
  })

  route('POST', `${workspace}/data-purges`, {
    params: workspaceParams,
    body: object({ scope: choice('workspace'), confirmName: text(1, 40) }, ['scope', 'confirmName']),
  }, ({ data }, session, request, reply) => {
    const { workspaceId } = request.params
    const { view, replayed } = data.createOperation(
      session, workspaceId, 'data_purge', request.headers['idempotency-key'],
      request.headers['x-workbench-confirmation'], request.body,
    )
    operationHeaders(reply, workspaceId, view)
    return reply.code(replayed ? 200 : 202).send(view)
  })

  route('GET', `${workspace}/data-retention`, {
    params: workspaceParams,
  }, ({ data }, { user }, request) => data.retentionStatus(user.id, request.params.workspaceId))

  route('GET', `${workspace}/data-operations`, {
    params: workspaceParams,
  }, ({ data }, { user }, request) => data.latestOperations(user.id, request.params.workspaceId))
}
