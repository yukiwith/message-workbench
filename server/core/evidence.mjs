import { ApiError } from '../access/problem.mjs'
import { changedFields, itemContent, readItemInput } from './item-input.mjs'
import { evidenceTimestamp, missingRelativeDateAnchor } from './source-time.mjs'

const reviewReasons = new Set(['MODEL_UNAVAILABLE', 'INVALID_MODEL_RESULT', 'INSUFFICIENT_EVIDENCE', 'AMBIGUOUS_TIME'])
const timeFields = ['dueAt', 'startAt', 'endAt']
const evidenceFields = new Set(['title', 'action', 'assignee', 'dueAt', 'summary', 'priority', 'startAt', 'endAt'])
const titleWords = new Intl.Segmenter('zh-CN', { granularity: 'word' })

function comparableText(text) {
  return text.normalize('NFKC').replace(/\s+/gu, '')
}

function readSourceEvidence(entries, text, item) {
  const valid = new Map()
  const seen = new Set()
  let invalid = false
  for (const entry of entries) {
    const { field, origin, quote, start, end } = entry ?? {}
    if (!evidenceFields.has(field) || (item && item[field] == null) || origin !== 'source' || seen.has(field)
        || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > text.length
        || typeof quote !== 'string' || !quote.trim() || !quote.isWellFormed() || text.slice(start, end) !== quote) {
      invalid = true
      continue
    }
    seen.add(field)
    valid.set(field, { field, origin, quote, start, end })
  }
  return { valid, invalid }
}

function valueSupported(field, value, quote, originalText) {
  if (field === 'title') {
    const words = [...titleWords.segment(value.normalize('NFKC').toLowerCase())]
      .filter(part => part.isWordLike).map(part => part.segment)
    const original = originalText.normalize('NFKC').toLowerCase()
    const anchor = quote.normalize('NFKC').toLowerCase()
    return words.length > 0 && words.every(word => original.includes(word))
      && words.filter(word => anchor.includes(word)).length >= Math.ceil(words.length / 2)
  }
  if (field === 'priority') {
    const priorities = new Set(comparableText(quote).toUpperCase().match(/P[0-3](?![0-9])/gu))
    return priorities.size === 1 && priorities.has(value)
  }
  if (field === 'assignee') return value.userId === null && comparableText(quote).includes(comparableText(value.displayName))
  return comparableText(quote).includes(comparableText(value))
}

export function validateOrganizerDraft(draft, { original_text: text, occurred_at: occurredAt, parse_time_zone: timeZone }) {
  const malformed = { item: null, evidence: [], reasons: ['INVALID_MODEL_RESULT'] }
  if (draft?.schemaVersion !== 1 || !['candidate', 'review_required'].includes(draft.disposition)
      || !Array.isArray(draft.evidence) || draft.evidence.length > evidenceFields.size
      || !Array.isArray(draft.reasons) || draft.reasons.length > reviewReasons.size
      || draft.reasons.some(reason => !reviewReasons.has(reason))
      || (draft.item == null && draft.disposition === 'candidate')) return malformed

  let item = null
  if (draft.item !== null) {
    try {
      item = readItemInput(draft.item)
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
      return malformed
    }
  }

  const { valid, invalid } = readSourceEvidence(draft.evidence, text, item)
  const reasons = new Set(draft.reasons)
  if (invalid) reasons.add('INSUFFICIENT_EVIDENCE')
  if (missingRelativeDateAnchor(text, occurredAt)) reasons.add('AMBIGUOUS_TIME')
  let verifiedStart = null
  for (const [field, value] of Object.entries(item ?? {})) {
    if (field === 'kind' || value === null) continue
    const quote = valid.get(field)?.quote
    if (!quote) {
      reasons.add('INSUFFICIENT_EVIDENCE')
    } else if (timeFields.includes(field)) {
      const timestamp = evidenceTimestamp(quote, { occurredAt, timeZone, verifiedStart: field === 'endAt' ? verifiedStart : null })
      if (timestamp !== Date.parse(value)) {
        valid.delete(field)
        reasons.add('AMBIGUOUS_TIME')
      } else if (field === 'startAt') {
        verifiedStart = timestamp
      }
    } else if (!valueSupported(field, value, quote, text)) {
      valid.delete(field)
      reasons.add('INSUFFICIENT_EVIDENCE')
    }
  }
  if (draft.disposition === 'review_required' && !reasons.size) reasons.add('INSUFFICIENT_EVIDENCE')
  return { item, evidence: [...valid.values()], reasons: [...reasons] }
}

export function preserveManualFields({ item, evidence, reasons }, prior, source) {
  if (!prior || !item || reasons.length) return { item, evidence, reasons }
  if (prior.kind !== item.kind) return { item, evidence, reasons: ['INSUFFICIENT_EVIDENCE'] }

  const content = itemContent(prior)
  const protectedFields = new Map(prior.evidence.filter(entry => entry.origin === 'manual').map(entry => [entry.field, entry]))
  const merged = { ...item }
  for (const field of protectedFields.keys()) merged[field] = content[field]
  const endSource = evidence.find(entry => entry.field === 'endAt' && entry.origin === 'source')
  if (endSource && !protectedFields.has('endAt') && merged.startAt !== item.startAt) {
    const checkedEnd = evidenceTimestamp(endSource.quote, {
      occurredAt: source.occurred_at, timeZone: source.parse_time_zone, verifiedStart: Date.parse(merged.startAt),
    })
    if (checkedEnd !== Date.parse(item.endAt)) return { item, evidence, reasons: ['AMBIGUOUS_TIME'] }
  }
  try {
    return {
      item: readItemInput(merged),
      evidence: [...evidence.filter(entry => !protectedFields.has(entry.field)), ...protectedFields.values()],
      reasons,
    }
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    return { item, evidence, reasons: ['AMBIGUOUS_TIME'] }
  }
}

export function manualEvidence(prior, content, changes, source) {
  const changed = new Set(changes.map(change => change.field))
  const previous = new Map(prior?.evidence.map(entry => [entry.field, entry]))
  const endSource = previous.get('endAt')
  if (content.endAt && changed.has('startAt') && endSource?.origin === 'source') {
    const checkedEnd = evidenceTimestamp(endSource.quote, {
      occurredAt: source.occurred_at, timeZone: source.parse_time_zone, verifiedStart: Date.parse(content.startAt),
    })
    if (checkedEnd !== Date.parse(content.endAt)) changed.add('endAt')
  }
  return Object.entries(content).flatMap(([field, value]) => {
    if (field === 'kind' || value == null) return []
    const entry = changed.has(field) ? { field, origin: 'manual', quote: null, start: null, end: null } : previous.get(field)
    return entry ? [entry] : []
  })
}

export function itemRevision(prior, content, evidence, fieldChanges = changedFields(itemContent(prior), content)) {
  const oldEvidence = new Map(prior?.evidence.map(entry => [entry.field, entry]))
  const newEvidence = new Map(evidence.map(entry => [entry.field, entry]))
  const changes = [...fieldChanges]
  const changed = new Set(changes.map(change => change.field))
  for (const [field, after] of newEvidence) {
    if (!changed.has(field) && JSON.stringify(oldEvidence.get(field)) !== JSON.stringify(after)) {
      changes.push({ field, before: content[field], after: content[field] })
    }
  }
  return changes.map(change => {
    const beforeEvidence = oldEvidence.get(change.field) ?? null
    const afterEvidence = newEvidence.get(change.field) ?? null
    return beforeEvidence || afterEvidence ? { ...change, beforeEvidence, afterEvidence } : change
  })
}
