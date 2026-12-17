import { inWriteTransaction } from '../storage/sqlite.mjs'
import { openTodoDueInRange, readableItemMessage } from './item-scope.mjs'
import { localDayRange } from '../../shared/time.mjs'

const commands = new Map([['今天待办', 'today'], ['后续日程', 'upcoming']])
const maxResults = 10
const localDetails = '详情请在运行工作台的电脑上查看。'

export function conversationQueryCommand(text) {
  return commands.get(text) ?? null
}

export function createConversationQueryService(db, { conversations, now = Date.now }) {
  function findResults({ workspaceId, userId, conversationId, timeZone, type }, command) {
    const timestamp = now()
    const today = command === 'today'
    const group = type === 'group'
    const disclosureJoin = group ? `JOIN item_disclosures d ON d.workspace_id = i.workspace_id AND d.item_id = i.id
      AND d.conversation_id = ? AND d.state = 'approved' AND d.content_version = i.content_version` : ''
    const timeFilter = today ? openTodoDueInRange : "i.kind = 'schedule' AND i.start_at >= ?"
    const order = today ? 'i.due_at, i.id' : 'i.start_at, i.id'
    const parameters = group ? [conversationId] : []
    parameters.push(workspaceId, userId, ...(today ? localDayRange(timestamp, timeZone) : [timestamp]), maxResults)
    return db.prepare(`
      SELECT ${group ? 'd.summary' : 'i.title, i.due_at, i.start_at, i.end_at'}
      FROM items i JOIN messages m ON m.workspace_id = i.workspace_id AND m.id = i.message_id
      ${disclosureJoin}
      WHERE i.workspace_id = ? AND ${readableItemMessage} AND ${timeFilter}
      ORDER BY ${order} LIMIT ?
    `).all(...parameters)
  }

  function formatResult(access, command, rows) {
    if (!rows.length) return `当前没有可查询的安排。${localDetails}`
    if (access.type === 'group') return rows.map(row => row.summary).join('\n')

    const times = new Intl.DateTimeFormat('zh-CN', {
      timeZone: access.timeZone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    })
    const lines = command === 'today'
      ? rows.map(row => `${row.title} · 截止 ${times.format(row.due_at)}`)
      : rows.map(row => `${row.title} · ${times.format(row.start_at)}${row.end_at === null ? '' : ` 至 ${times.format(row.end_at)}`}`)
    return [...lines, localDetails].join('\n')
  }

  return {
    // Called after transport authentication and metadata-based mention removal.
    // When consumed by the bridge, run in the same transaction as the delivery permit.
    resolve(event, command = conversationQueryCommand(event?.text)) {
      if (command !== 'today' && command !== 'upcoming') return null

      const resolve = () => {
        const access = conversations.queryAccess(event)
        if (!access) return null
        if (!access.userId) return { command, text: `当前会话无法查询事项。${localDetails}` }
        return { command, text: formatResult(access, command, findResults(access, command)) }
      }
      return db.isTransaction ? resolve() : inWriteTransaction(db, resolve)
    },
  }
}
