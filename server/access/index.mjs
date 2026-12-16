import { createItemService } from '../core/items.mjs'
import { createMessageService } from '../core/messages.mjs'
import { createConversationQueryService } from '../core/conversation-queries.mjs'
import { createDisclosureService } from '../core/disclosures.mjs'
import { createConnectionService } from './connections.mjs'
import { createConversationService } from './conversations.mjs'
import { createSessionService } from './sessions.mjs'
import { createAccessStore } from './store.mjs'
import { createWorkspaceService } from './workspaces.mjs'

export function createAccessServices(db, { now = Date.now } = {}) {
  const store = createAccessStore(db, now)
  const workspaces = createWorkspaceService(db, { ...store, now })
  const dependencies = { ...store, requireMember: workspaces.requireMember, now }
  const messages = createMessageService(db, dependencies)
  const items = createItemService(db, { ...dependencies, messages })
  const conversations = createConversationService(db, dependencies)
  return {
    sessions: createSessionService(db),
    workspaces,
    connections: createConnectionService(db, { ...dependencies, recordVerifiedReferences: conversations.recordVerifiedReferences }),
    conversations,
    conversationQueries: createConversationQueryService(db, { conversations, now }),
    messages,
    items,
    disclosures: createDisclosureService(db, { ...dependencies, items, messages, conversations }),
  }
}
