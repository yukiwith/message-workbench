import { createChannelRegistry } from '../channels/registry.mjs'
import { inWriteTransaction, openSQLite } from '../storage/sqlite.mjs'

function requiredText(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${field} 必须是非空文本`)
  return value
}

function utcTimestamp(value, field) {
  const text = requiredText(value, field)
  const date = new Date(text)
  if (text.length !== 24 || !Number.isFinite(date.getTime()) || date.toISOString() !== text) {
    throw new TypeError(`${field} 必须是带毫秒和 Z 后缀的 UTC 时间`)
  }
  return text
}

export function validateExtraction(draft, originalText) {
  if (draft?.kind === 'unprocessed') {
    return { kind: 'unprocessed', reason: requiredText(draft.reason, 'reason') }
  }

  const kind = draft?.kind
  if (!['todo', 'notification', 'schedule'].includes(kind)) throw new TypeError('未知的整理结果类型')
  const title = requiredText(draft.title, 'title')
  const quote = requiredText(draft.quote, 'quote')
  if (!originalText.includes(quote)) throw new Error('证据引文在原文中不存在')

  const common = { kind, title, quote }
  if (kind === 'todo') {
    return {
      ...common,
      action: requiredText(draft.action, 'action'),
      dueAt: draft.dueAt == null ? null : utcTimestamp(draft.dueAt, 'dueAt'),
    }
  }

  if (kind === 'notification') {
    const priority = draft.priority
    if (!['P0', 'P1', 'P2', 'P3'].includes(priority)) throw new TypeError('通知优先级必须是 P0 至 P3')
    return { ...common, priority }
  }

  const startAt = utcTimestamp(draft.startAt, 'startAt')
  const endAt = draft.endAt == null ? null : utcTimestamp(draft.endAt, 'endAt')
  if (endAt && endAt < startAt) throw new RangeError('日程结束时间早于开始时间')
  return { ...common, startAt, endAt }
}

export function createWorkbench(db, { adapters, connections, extractionQueue, legacyStorage = false }) {
  const registry = createChannelRegistry(adapters)
  const byConnection = new Map()

  for (const connection of connections) {
    const id = requiredText(connection.id, 'connection.id')
    const workspaceId = requiredText(connection.workspaceId, 'connection.workspaceId')
    if (byConnection.has(id)) throw new Error(`接入连接已配置：${id}`)
    byConnection.set(id, { workspaceId, adapter: registry.get(connection.channelId) })
  }

  const registerRaw = db.prepare(`
    INSERT INTO raw_messages (
      workspace_id, channel_id, connection_id, conversation_id, external_message_id,
      sender_id, occurred_at, original_text
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, channel_id, connection_id, conversation_id, external_message_id) DO NOTHING
  `)

  const rawBySource = db.prepare(`
    SELECT id, sender_id, occurred_at, original_text FROM raw_messages
    WHERE workspace_id = ? AND channel_id = ? AND connection_id = ?
      AND conversation_id = ? AND external_message_id = ?
  `)

  const rawByWorkspace = db.prepare('SELECT original_text FROM raw_messages WHERE workspace_id = ? AND id = ?')
  const saveExtraction = db.prepare(`
    INSERT INTO extractions (raw_id, content_json) VALUES (?, ?)
    ON CONFLICT (raw_id) DO NOTHING
  `)
  const extractionById = db.prepare('SELECT content_json FROM extractions WHERE raw_id = ?')
  const inboxTime = legacyStorage ? 'r.occurred_at' : 'r.received_at'
  const readInbox = db.prepare(`
    SELECT r.id, r.channel_id, r.connection_id, r.conversation_id, r.external_message_id,
           r.occurred_at, r.original_text, e.content_json
    FROM raw_messages r LEFT JOIN extractions e ON e.raw_id = r.id
    WHERE r.workspace_id = ? ORDER BY ${inboxTime} DESC, r.id DESC
  `)

  return {
    receive(connectionId, inboundEvent) {
      const connection = byConnection.get(connectionId)
      if (!connection) throw new Error(`接入连接未启用：${connectionId}`)

      const { workspaceId, adapter } = connection
      const message = adapter.normalizeIncoming(inboundEvent)
      const source = [
        workspaceId, adapter.id, connectionId,
        requiredText(message.conversationId, 'conversationId'),
        requiredText(message.messageId, 'messageId'),
      ]
      const senderId = requiredText(message.senderId, 'senderId')
      const occurredAt = utcTimestamp(message.occurredAt, 'occurredAt')
      const storedTime = legacyStorage ? occurredAt : Date.parse(occurredAt)
      const text = requiredText(message.text, 'text')

      return inWriteTransaction(db, () => {
        const inserted = registerRaw.run(...source, senderId, storedTime, text).changes === 1
        const stored = rawBySource.get(...source)
        if (stored.sender_id !== senderId || stored.occurred_at !== storedTime || stored.original_text !== text) {
          throw new Error('同一消息标识对应的原文、发送者或时间发生冲突')
        }
        if (inserted) extractionQueue?.enqueue(workspaceId, stored.id)
        return { rawId: stored.id, workspaceId, inserted }
      })
    },

    applyExtraction(workspaceId, rawId, draft, { lease } = {}) {
      return inWriteTransaction(db, () => {
        const raw = rawByWorkspace.get(workspaceId, rawId)
        if (!raw) throw new Error('当前工作区未找到这条原始消息')

        const result = validateExtraction(draft, raw.original_text)
        const content = JSON.stringify(result)
        const inserted = saveExtraction.run(rawId, content).changes === 1
        if (!inserted && extractionById.get(rawId).content_json !== content) {
          throw new Error('该消息已有不同的整理结果')
        }

        if (lease) {
          const state = result.kind === 'unprocessed' ? 'review_required' : 'completed'
          if (!extractionQueue?.finish({ ...lease, workspaceId, rawId }, state)) {
            throw new Error('整理任务租约已失效')
          }
        }
        return { rawId, inserted, result }
      })
    },

    listInbox(workspaceId) {
      return readInbox.all(workspaceId).map(row => ({
        rawId: row.id,
        channelId: row.channel_id,
        connectionId: row.connection_id,
        conversationId: row.conversation_id,
        messageId: row.external_message_id,
        occurredAt: row.occurred_at === null ? null : new Date(row.occurred_at).toISOString(),
        originalText: row.original_text,
        result: row.content_json ? JSON.parse(row.content_json) : null,
      }))
    },
  }
}

// Keep the M0 demo and its optional file format available for future explicit import.
export function openWorkbench({ databasePath = ':memory:', ...options }) {
  const db = openSQLite(databasePath)
  try {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'schema_migrations'").get()) {
      throw new Error('M0 演示入口只支持 M0 数据库。')
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS raw_messages (
        id INTEGER PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        external_message_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        original_text TEXT NOT NULL,
        UNIQUE (workspace_id, channel_id, connection_id, conversation_id, external_message_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS extractions (
        raw_id INTEGER PRIMARY KEY REFERENCES raw_messages(id),
        content_json TEXT NOT NULL
      ) STRICT;
    `)
    return { ...createWorkbench(db, { ...options, legacyStorage: true }), close: () => db.close() }
  } catch (error) {
    db.close()
    throw error
  }
}
