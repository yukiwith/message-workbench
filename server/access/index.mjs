import { createBridgeService } from '../bridge/service.mjs'
import { createItemService } from '../core/items.mjs'
import { createMessageService } from '../core/messages.mjs'
import { createConversationQueryService } from '../core/conversation-queries.mjs'
import { createDisclosureService } from '../core/disclosures.mjs'
import { createChannelIncidentService } from './channel-incidents.mjs'
import { createConnectionService } from './connections.mjs'
import { createConversationService } from './conversations.mjs'
import { createSessionService } from './sessions.mjs'
import { createAccessStore } from './store.mjs'
import { createWorkspaceService } from './workspaces.mjs'

export function createAccessServices(db, { now = Date.now, bridgeKeys = new Map() } = {}) {
  const store = createAccessStore(db, now)
  const workspaces = createWorkspaceService(db, { ...store, now })
  const dependencies = { ...store, requireMember: workspaces.requireMember, now }
  const messages = createMessageService(db, dependencies)
  const items = createItemService(db, { ...dependencies, messages })
  const conversations = createConversationService(db, dependencies)
  const connections = createConnectionService(db, {
    ...dependencies,
    recordVerifiedReferences: conversations.recordVerifiedReferences,
    isBridgeConfigured: connectionId => [...bridgeKeys.values()].some(key => key.connectionIds.has(connectionId)),
  })
  const conversationQueries = createConversationQueryService(db, { conversations, now })
  const channelIncidents = createChannelIncidentService(db, dependencies)
  return {
    sessions: createSessionService(db),
    workspaces,
    connections,
    conversations,
    conversationQueries,
    messages,
    items,
    disclosures: createDisclosureService(db, { ...dependencies, items, messages, conversations }),
    channelIncidents,
    bridge: createBridgeService(db, { connections, channelIncidents, messages, conversationQueries,
      bridgeDigest: store.bridgeDigest, keys: bridgeKeys, now }),
  }
}
