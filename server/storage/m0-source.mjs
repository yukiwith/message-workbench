import { validateOrganizerDraft } from '../core/evidence.mjs'
import { validateExtraction } from '../core/workbench.mjs'
import { MaintenanceError } from './migrate.mjs'

const sourceKey = ['workspace_id', 'channel_id', 'connection_id', 'conversation_id', 'external_message_id']
const rawFields = [...sourceKey, 'sender_id', 'occurred_at', 'original_text']
const tables = { raw_messages: ['id', ...rawFields], extractions: ['raw_id', 'content_json'] }

function assertM0Schema(db) {
  const schema = db.prepare(`
    SELECT name, type, strict FROM pragma_table_list
    WHERE schema = 'main' AND name NOT GLOB 'sqlite_*'
  `).all()
  const invalid = () => new MaintenanceError('源文件不是可识别的 M0 数据库结构。')
  if (db.prepare('PRAGMA user_version').get().user_version !== 0
      || schema.length !== 2
      || schema.some(table => !Object.hasOwn(tables, table.name) || table.type !== 'table' || table.strict !== 1)) {
    throw invalid()
  }
  const listColumns = db.prepare('SELECT name, type, pk, "notnull", hidden FROM pragma_table_xinfo(?)')
  for (const [table, expected] of Object.entries(tables)) {
    const columns = listColumns.all(table)
    if (columns.length !== expected.length || columns.some((column, index) =>
      column.name !== expected[index] || column.hidden !== 0
      || (index === 0 ? column.type !== 'INTEGER' || column.pk !== 1
        : column.type !== 'TEXT' || column.pk !== 0 || column.notnull !== 1))) {
      throw invalid()
    }
  }
  const indexColumns = db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno')
  const sourceIndexes = db.prepare('SELECT name FROM pragma_index_list(\'raw_messages\') WHERE "unique" AND NOT partial').all()
  const hasSourceKey = sourceIndexes.some(({ name }) => {
    const columns = indexColumns.all(name)
    return columns.length === sourceKey.length && columns.every((column, index) => column.name === sourceKey[index])
  })
  const references = db.prepare("PRAGMA foreign_key_list('extractions')").all()
  if (!hasSourceKey || references.length !== 1 || references[0].table !== 'raw_messages'
      || references[0].from !== 'raw_id' || references[0].to !== 'id') {
    throw invalid()
  }
}

export function readM0Rows(db) {
  assertM0Schema(db)
  const rows = db.prepare(`
    SELECT r.*, e.content_json
    FROM raw_messages r LEFT JOIN extractions e ON e.raw_id = r.id
    ORDER BY r.id
  `)
  rows.setReadBigInts(true)

  return function* readRows() {
    for (const row of rows.iterate()) {
      const sourceRef = `m0:${row.id}`
      const occurredAt = Date.parse(row.occurred_at)
      if (rawFields.some(field => typeof row[field] !== 'string' || !row[field].trim())
          || !Number.isSafeInteger(occurredAt) || row.occurred_at.length !== 24
          || new Date(occurredAt).toISOString() !== row.occurred_at) {
        throw new MaintenanceError(`M0 原文来源或时间无效（${sourceRef}）。`)
      }
      let legacyDraft = null
      if (row.content_json !== null) {
        try {
          legacyDraft = validateExtraction(JSON.parse(row.content_json), row.original_text)
        } catch (error) {
          throw new MaintenanceError(`M0 整理记录无效（${sourceRef}）。`, { cause: error })
        }
      }
      yield { ...row, sourceRef, occurredAt, legacyDraft }
    }
  }
}

export function convertM0Draft(row, timeZone) {
  const draft = row.legacyDraft
  if (!draft) return null
  const reasons = ['INSUFFICIENT_EVIDENCE']
  if (draft.kind === 'unprocessed') return { item: null, evidence: [], reasons }

  const { kind, title, quote } = draft
  const item = { kind, title }
  if (kind === 'todo') Object.assign(item, { action: draft.action, dueAt: draft.dueAt })
  if (kind === 'notification') Object.assign(item, { summary: quote, priority: draft.priority })
  if (kind === 'schedule') Object.assign(item, { startAt: draft.startAt, endAt: draft.endAt })

  const start = row.original_text.indexOf(quote)
  // M0 saved one quote. Keep a field reference only when current evidence checks support it.
  const evidence = Object.keys(item).filter(field => field !== 'kind' && item[field] !== null)
    .map(field => ({ field, origin: 'source', quote, start, end: start + quote.length }))
  return validateOrganizerDraft({ schemaVersion: 1, disposition: 'review_required', item, evidence, reasons }, {
    original_text: row.original_text,
    occurred_at: row.occurredAt,
    parse_time_zone: timeZone,
  })
}
