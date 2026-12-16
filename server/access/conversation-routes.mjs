import { workspace, positiveVersion, object, params, pageQuery } from './route-schemas.mjs'

const connectionPath = `${workspace}/connections/:connectionId`
const conversationParams = params('workspaceId', 'connectionId', 'conversationId')
const senderParams = params('workspaceId', 'connectionId', 'senderRef')

const conversationPermissions = object({
  expectedVersion: positiveVersion,
  allowIntake: { type: 'boolean' },
  allowQuery: { type: 'boolean' },
  allowReply: { type: 'boolean' },
}, ['expectedVersion', 'allowIntake', 'allowQuery', 'allowReply'])

const senderMapping = object({
  expectedVersion: positiveVersion,
  memberUserId: { anyOf: [{ type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' }, { type: 'null' }] },
}, ['expectedVersion', 'memberUserId'])

export function registerConversationRoutes(route) {
  route('GET', `${connectionPath}/conversations`, {
    params: params('workspaceId', 'connectionId'),
    querystring: pageQuery,
  }, ({ conversations }, { user }, request) => conversations.listConversations(
    user.id,
    request.params.workspaceId,
    request.params.connectionId,
    request.query,
  ))

  route('PUT', `${connectionPath}/conversations/:conversationId`, {
    params: conversationParams,
    body: conversationPermissions,
  }, ({ conversations }, { user }, request) => conversations.putConversation(
    user.id,
    request.params.workspaceId,
    request.params.connectionId,
    request.params.conversationId,
    request.body,
  ))

  route('GET', `${connectionPath}/senders`, {
    params: params('workspaceId', 'connectionId'),
    querystring: pageQuery,
  }, ({ conversations }, { user }, request) => conversations.listSenders(
    user.id,
    request.params.workspaceId,
    request.params.connectionId,
    request.query,
  ))

  route('PUT', `${connectionPath}/senders/:senderRef`, {
    params: senderParams,
    body: senderMapping,
  }, ({ conversations }, { user }, request) => conversations.putSender(
    user.id,
    request.params.workspaceId,
    request.params.connectionId,
    request.params.senderRef,
    request.body,
  ))
}
