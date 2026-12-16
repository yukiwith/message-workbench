import { ApiError } from '../access/problem.mjs'
import { formatTimestamp, readTimestamp } from './validation.mjs'

const kindFields = {
  todo: ['action', 'assignee', 'dueAt'],
  notification: ['summary', 'priority'],
  schedule: ['startAt', 'endAt', 'summary'],
}

function invalid(detail) {
  return new ApiError(422, 'INVALID_INPUT', detail)
}

function itemFields(kind) {
  if (!Object.hasOwn(kindFields, kind)) throw invalid('事项类型无效。')
  return kindFields[kind]
}

function requiredText(value, field, maxLength) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text || !text.isWellFormed() || [...text].length > maxLength || text.includes('\0')) {
    throw invalid(`${field} 须包含 1 至 ${maxLength} 个字符。`)
  }
  return text
}

function optionalTime(value, field) {
  return value == null ? null : formatTimestamp(readTimestamp(value, field))
}

function assigneeValue(value) {
  if (value == null) return null
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['displayName', 'userId'].includes(key))) {
    throw invalid('负责人格式无效。')
  }
  const userId = value.userId ?? null
  if (userId !== null && (typeof userId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(userId))) {
    throw invalid('负责人账号无效。')
  }
  return { displayName: requiredText(value.displayName, '负责人', 80), userId }
}

function normalizeItem(input) {
  const fields = itemFields(input.kind)
  if (Object.keys(input).some(field => field !== 'kind' && field !== 'title' && !fields.includes(field))) {
    throw invalid('事项包含与类别不符的字段。')
  }
  const common = { kind: input.kind, title: requiredText(input.title, '标题', 120) }

  if (input.kind === 'todo') {
    return {
      ...common,
      action: requiredText(input.action, '待办动作', 500),
      assignee: assigneeValue(input.assignee),
      dueAt: optionalTime(input.dueAt, '截止时间'),
    }
  }

  if (input.kind === 'notification') {
    const priority = input.priority ?? null
    if (priority !== null && !['P0', 'P1', 'P2', 'P3'].includes(priority)) throw invalid('通知优先级无效。')
    return { ...common, summary: requiredText(input.summary, '通知内容', 500), priority }
  }

  const start = readTimestamp(input.startAt, '开始时间')
  const end = input.endAt == null ? null : readTimestamp(input.endAt, '结束时间')
  if (end !== null && end < start) throw invalid('结束时间须等于或晚于开始时间。')
  if (input.summary !== undefined && typeof input.summary !== 'string') throw invalid('日程摘要须为文本。')
  const summary = input.summary?.trim()
  const item = { ...common, startAt: formatTimestamp(start), endAt: formatTimestamp(end) }
  if (summary) item.summary = requiredText(summary, '日程摘要', 500)
  return item
}

export function readItemInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('事项格式无效。')
  return normalizeItem(input)
}

export function itemContent(view) {
  if (!view) return null
  const fields = ['kind', 'title', ...itemFields(view.kind)]
  return Object.fromEntries(fields.filter(field => view[field] !== undefined).map(field => [field, view[field]]))
}

export function applyItemChanges(current, changes) {
  const fields = itemFields(current.kind)
  if (!changes || Object.keys(changes).length === 0
      || Object.keys(changes).some(field => field !== 'title' && !fields.includes(field))) {
    throw invalid('请提供适合当前事项类别的修改字段。')
  }
  return normalizeItem({ ...current, ...changes })
}

export function changedFields(before, after) {
  const fields = new Set([...Object.keys(before ?? {}), ...Object.keys(after)])
  return [...fields].flatMap(field => {
    const oldValue = before?.[field] ?? null
    const newValue = after[field] ?? null
    return JSON.stringify(oldValue) === JSON.stringify(newValue) ? [] : [{ field, before: oldValue, after: newValue }]
  })
}
