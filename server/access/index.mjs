import { createBridgeService } from '../bridge/service.mjs'
import { resolveBridgeConnectionIds } from '../bridge/wecom-scope.mjs'
import { createItemService } from '../core/items.mjs'
import { createMessageService } from '../core/messages.mjs'
import { createConversationQueryService } from '../core/conversation-queries.mjs'
import { createDisclosureService } from '../core/disclosures.mjs'
import { createChannelIncidentService } from './channel-incidents.mjs'
import { createConnectionService } from './connections.mjs'
import { createDataManagement } from './data-management.mjs'
import { createWecomBindingService } from './wecom-bindings.mjs'
import { createConversationService } from './conversations.mjs'
import { createSessionService } from './sessions.mjs'
import { createAccessStore } from './store.mjs'
import { createWorkspaceService } from './workspaces.mjs'
import { createUserPreferenceService } from './user-preferences.mjs'

export function createAccessServices(db, {
  now = Date.now, bridgeKeys = new Map(), writeWeComCredentials, hasHistoricalBackups,
} = {}) {
  const store = createAccessStore(db, now)
  const workspaces = createWorkspaceService(db, { ...store, now })
  const dependencies = { ...store, requireMember: workspaces.requireMember, now }
  const messages = createMessageService(db, dependencies)
  const items = createItemService(db, { ...dependencies, messages })
  const conversations = createConversationService(db, dependencies)
  const wecomBindings = createWecomBindingService(db, {
    ...dependencies,
    recordVerifiedReferences: conversations.recordVerifiedReferences,
    bridgeDigest: store.bridgeDigest,
    bridgeKeys,
    writeWeComCredentials,
  })
  const connections = createConnectionService(db, {
    ...dependencies,
    recordVerifiedReferences: conversations.recordVerifiedReferences,
    isBridgeConfigured: connectionId => [...bridgeKeys.values()]
      .some(key => resolveBridgeConnectionIds(db, key.connectionIds).has(connectionId)),
    isEnrollmentStaged: wecomBindings.isStaged,
    isWeComCredentialSavePending: wecomBindings.isCredentialSavePending,
  })
  const conversationQueries = createConversationQueryService(db, { conversations, now })
  const channelIncidents = createChannelIncidentService(db, dependencies)
  const disclosures = createDisclosureService(db, { ...dependencies, items, messages, conversations })
  return {
    sessions: createSessionService(db, { now }),
    userPreferences: createUserPreferenceService(db),
    workspaces,
    data: createDataManagement(db, { ...dependencies, messages, disclosures, hasHistoricalBackups }),
    connections,
    wecomBindings,
    conversations,
    conversationQueries,
    messages,
    items,
    disclosures,
    channelIncidents,
    bridge: createBridgeService(db, { connections, channelIncidents, messages, conversationQueries,
      wecomBindings, resolveBridgeConnectionIds, bridgeDigest: store.bridgeDigest, keys: bridgeKeys, now }),
  }
}
