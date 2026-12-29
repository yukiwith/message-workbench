import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ApiProblem, messagePath, requestJson } from './api.js'
import { MessageDeleteAction } from './message-delete.jsx'
import { queueSections } from './workbench.jsx'

const dateFields = new Set(['dueAt', 'startAt', 'endAt'])

const fieldNames = {
  action: '动作',
  assignee: '负责人',
  dueAt: '截止时间',
  endAt: '结束时间',
  kind: '类型',
  priority: '优先级',
  readAt: '阅读状态',
  startAt: '开始时间',
  summary: '通知内容',
  title: '标题',
  visibility: '共享范围',
}

const reasonCopy = {
  MODEL_DISABLED: {
    title: '等待人工复核',
    detail: '当前整理方式为人工复核。请选择类别，并对照原文填写需要的字段。',
    tone: 'warning',
  },
  MODEL_UNAVAILABLE: {
    title: '整理服务暂不可用',
    detail: '原文已保存，可以重试整理，也可以直接人工复核。',
    tone: 'danger',
  },
  INVALID_MODEL_RESULT: {
    title: '整理结果无法使用',
    detail: '原文仍然保留。请核对原文后人工确认。',
    tone: 'warning',
  },
  INSUFFICIENT_EVIDENCE: {
    title: '原文依据不足',
    detail: '请对照原文填写能够确认的事项字段。',
    tone: 'warning',
  },
  AMBIGUOUS_TIME: {
    title: '时间待确认',
    detail: '请核对原消息时间，并填写可以确认的日期与时间。',
    tone: 'warning',
  },
  CANDIDATE_CHANGED: {
    title: '整理结果已更新',
    detail: '请重新打开原文，核对当前整理结果。',
    tone: 'warning',
  },
}

const historyLabels = {
  'message.received': '收到原文',
  manual_review: '人工复核',
  item_updated: '保存修订',
  'message.visibility_changed': '共享范围已更改',
  completion_changed: '更新待办状态',
  reading_changed: '更新阅读状态',
  'extraction.started': '开始整理',
  'extraction.completed': '完成整理',
  'extraction.failed': '整理未完成',
}

const kindNames = {
  todo: '待办',
  notification: '通知',
  schedule: '日程',
}

const sourceNames = {
  web: '网页提交',
  wecom: '企业微信',
  wechat: '个人微信',
}

function displayTime(value, timeZone) {
  if (!value) return '未提供'
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return '时间无效'
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: timeZone || 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date)
}

function sourceName(channel) {
  return sourceNames[channel] || '未知来源'
}

function processingState(detail) {
  if (detail.item?.kind === 'todo') {
    return detail.item.completionState === 'done' ? ['已完成', 'green'] : ['待处理', 'blue']
  }
  if (detail.item?.kind === 'notification') {
    return detail.item.readAt ? ['已读', 'gray'] : ['未读', 'blue']
  }
  if (detail.item) return ['已确认', 'green']
  if (detail.processingState === 'review_required') return ['待复核', 'amber']
  if (detail.processingState === 'extracting') return ['整理中', 'amber']
  if (detail.processingState === 'queued') return ['待整理', 'blue']
  return ['已确认', 'green']
}

function Icon({ name }) {
  return <i className={`ico ico-${name}`} aria-hidden="true" />
}

function Chip({ children, tone = 'gray' }) {
  return <span className="chip" data-tone={tone}>{children}</span>
}

function formatFieldValue(field, value, timeZone) {
  if (value == null || value === '') return '未填写'
  if (field === 'assignee') return value.displayName || '未填写'
  if (field === 'kind') return kindNames[value] || String(value)
  if (field === 'visibility') return value === 'workspace' ? '工作区成员可见' : '仅自己可见'
  if (field === 'completionState') return value === 'done' ? '已完成' : '待处理'
  if (field === 'readAt') return value ? '已读' : '未读'
  if (dateFields.has(field)) return displayTime(value, timeZone)
  if (typeof value === 'object') return '已更新'
  return String(value)
}

function changedFieldsText(entry, timeZone) {
  if (!Array.isArray(entry.changedFields)) return ''
  return entry.changedFields
    .map(change => {
      const name = fieldNames[change.field] || change.field
      const before = formatFieldValue(change.field, change.before, timeZone)
      const after = formatFieldValue(change.field, change.after, timeZone)
      if (change.field === 'completionState') {
        return after === '已完成' ? '完成待办' : '重新打开待办'
      }
      if (change.field === 'readAt') return after === '已读' ? '标记已读' : '恢复未读'
      const evidenceChanged = Object.hasOwn(change, 'beforeEvidence')
        && Object.hasOwn(change, 'afterEvidence')
        && JSON.stringify(change.beforeEvidence) !== JSON.stringify(change.afterEvidence)
      if (evidenceChanged && Object.is(change.before, change.after)) return `${name}：人工修订`
      if (change.before == null && change.after != null) return `${name}：${after}`
      if (change.after == null) return `${name}：已清除`
      return `${name}：${before} → ${after}`
    })
    .join(' · ')
}

function historyLabel(entry) {
  if (entry.action === 'completion_changed') {
    const change = entry.changedFields?.find(field => field.field === 'completionState')
    return change?.after === 'done' ? '完成待办' : '重新打开待办'
  }
  if (entry.action === 'reading_changed') {
    const change = entry.changedFields?.find(field => field.field === 'readAt')
    return change?.after ? '标记已读' : '恢复未读'
  }
  return historyLabels[entry.action] || '更新记录'
}

function evidenceForItem(item, fallback = []) {
  if (Array.isArray(item?.evidence)) return item.evidence
  return fallback
}

function evidenceOffset(text, evidence) {
  if (!evidence || evidence.origin !== 'source' || typeof evidence.quote !== 'string' || !evidence.quote) return null
  const start = evidence.start
  const end = evidence.end
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > text.length) return null
  return text.slice(start, end) === evidence.quote ? { start, end, quote: evidence.quote } : null
}

function itemFields(item) {
  if (!item) return []
  if (item.kind === 'todo') return ['action', 'assignee', 'dueAt']
  if (item.kind === 'notification') return ['summary', 'priority']
  if (item.kind === 'schedule') return ['startAt', 'endAt']
  return []
}

function CandidateRevision({ detail, timeZone, canReview, busy, onConfirm, onKeep, readOnly }) {
  const candidate = detail.candidate
  const nextItem = candidate?.item
  if (!detail.item || !candidate?.id || !nextItem) return null

  return (
    <section className="banner" data-tone="warning" data-testid="candidate-revision-panel" aria-label="待确认的新整理结果">
      <strong>新整理结果待确认</strong>
      {!readOnly && <p>当前已确认事项仍保持生效。复核后确认才会替换当前版本。</p>}
      <div className="stack small">
        <span>{kindNames[nextItem.kind] || '待复核'} · {nextItem.title}</span>
        {itemFields(nextItem).filter(field => {
          const value = nextItem[field]
          return value !== undefined && value !== null && value !== ''
        }).map(field => (
          <span key={field}>{fieldNames[field] || field}：{formatFieldValue(field, nextItem[field], timeZone)}</span>
        ))}
      </div>
      {!readOnly && (canReview ? (
        <div className="inline">
          <button className="button primary" type="button" onClick={onConfirm} disabled={busy}>
            确认新结果
          </button>
          <button className="button secondary" type="button" onClick={onKeep} disabled={busy}>
            保留当前结果
          </button>
        </div>
      ) : <p className="small muted">仅所有者可以确认或放弃候选结果。</p>)}
    </section>
  )
}

function sourceDetails(detail, workspaceName, timeZone) {
  const source = detail.sourceInfo || {}
  const channel = source.channel || detail.source
  const rows = [
    ['来源', sourceName(channel)],
    ['工作区', workspaceName || '未提供'],
    [channel === 'web' ? '提交人' : '发送者', source.senderDisplayName || '未提供'],
    [channel === 'web' ? '网页入口' : '授权会话', source.conversationLabel || source.sessionName || (channel === 'web' ? '网页粘贴' : '未提供')],
    [channel === 'web' ? '提交标识' : '平台消息标识', channel === 'web' ? source.submissionId : source.platformMessageId],
    ['入箱时间', displayTime(source.receivedAt || detail.receivedAt, timeZone)],
    ['原消息时间', displayTime(source.occurredAt || detail.occurredAt, timeZone)],
    ['工作区时区', timeZone || 'Asia/Shanghai'],
  ]
  if (source.parseTimeZone && source.parseTimeZone !== timeZone) rows.push(['原文解析时区', source.parseTimeZone])
  if (source.platformLink) rows.push(['平台原文', source.platformLink])
  return rows.filter(([, value]) => value !== undefined && value !== null && value !== '')
}

function HistoryPanel({ detailId, detailVersion, workspaceId, userId, timeZone, apiPrefix }) {
  const [history, setHistory] = useState({ items: [], nextCursor: null, status: 'idle', error: '' })
  const requestRef = useRef(null)
  const requestNumberRef = useRef(0)
  const loadingRef = useRef(false)

  const load = useCallback(async cursor => {
    if (!workspaceId || !detailId || (cursor && loadingRef.current)) return
    loadingRef.current = true
    const controller = new AbortController()
    requestRef.current?.abort()
    requestRef.current = controller
    const requestNumber = ++requestNumberRef.current
    setHistory(previous => cursor
      ? { ...previous, status: 'loading', error: '' }
      : { items: [], nextCursor: null, status: 'loading', error: '' })
    const query = new URLSearchParams({ limit: '20' })
    if (cursor) query.set('cursor', cursor)
    const historyPath = messagePath(workspaceId, detailId, '/history')
    const path = apiPrefix ? historyPath.replace('/api/v1', apiPrefix) : historyPath
    try {
      const { data } = await requestJson(
        `${path}?${query}`,
        { signal: controller.signal },
      )
      if (controller.signal.aborted || requestNumber !== requestNumberRef.current) return
      setHistory(previous => ({
        items: cursor ? [...previous.items, ...(data.items || [])] : (data.items || []),
        nextCursor: data.nextCursor || null,
        status: 'ready',
        error: '',
      }))
    } catch (error) {
      if (controller.signal.aborted || requestNumber !== requestNumberRef.current) return
      setHistory(previous => ({
        ...previous,
        status: 'error',
        error: error instanceof ApiProblem ? error.detail : '无法读取处理记录。',
      }))
    } finally {
      if (requestNumber === requestNumberRef.current) loadingRef.current = false
    }
  }, [detailId, workspaceId, apiPrefix])

  useEffect(() => () => requestRef.current?.abort(), [detailId, workspaceId, userId])

  useEffect(() => {
    void load(null)
  }, [detailVersion, load, userId])

  const visibleItems = history.items.filter(entry => (
    !['reading_changed', 'read', 'unread'].includes(entry.action)
      || entry.actor?.id === userId
  ))

  return (
    <details className="history-panel">
      <summary>处理记录 {history.status === 'ready' && !history.nextCursor && <span className="numbers">{visibleItems.length}</span>}</summary>
      {history.status === 'loading' && history.items.length === 0 && <p className="small muted">正在读取处理记录…</p>}
      {history.status === 'error' && (
        <div className="stack small">
          <p className="muted">{history.error}</p>
          <button className="button secondary compact" type="button" onClick={() => void load(null)}>重试读取</button>
        </div>
      )}
      {history.status === 'ready' && visibleItems.length === 0 && <p className="small muted">暂无处理记录。</p>}
      {visibleItems.length > 0 && (
        <ol className="history-list">
          {visibleItems.map(entry => {
            const changed = changedFieldsText(entry, timeZone)
            return (
              <li key={entry.id}>
                <strong>{historyLabel(entry)}</strong>
                {changed && changed !== historyLabel(entry) && <p>{changed}</p>}
                <p>{entry.actor?.displayName || '本机用户'} · {displayTime(entry.at, timeZone)}</p>
              </li>
            )
          })}
        </ol>
      )}
      {history.nextCursor && (
        <button
          className="button secondary compact"
          type="button"
          disabled={history.status === 'loading'}
          onClick={() => void load(history.nextCursor)}
        >
          {history.status === 'loading' ? '正在读取…' : '加载更多处理记录'}
        </button>
      )}
    </details>
  )
}

export function MessageInspector({
  section,
  selectedMessageId,
  detail,
  detailLoading,
  detailError,
  timeZone,
  userId,
  canReview,
  canProcess,
  onBack,
  onToggleVisibility,
  onOpenReview,
  reviewNotice,
  onConfirmCandidate,
  onKeepCurrent,
  onToggleCompletion,
  onToggleReading,
  actionBusy,
  actionError,
  workspaceId,
  workspaceName,
  onRetryExtraction,
  readOnly,
  apiPrefix,
  onDelete,
}) {
  const [highlightedField, setHighlightedField] = useState('')
  const backControl = section === 'board' ? (
    <div className="drawer-heading"><span>事项详情</span>
      <button className="button icon-only inspect-back" type="button" onClick={onBack} aria-label="关闭事项详情"><Icon name="close" /></button>
    </div>
  ) : (
    <button className="button secondary inspect-back" type="button" onClick={onBack}>
      <Icon name="left" />返回列表
    </button>
  )

  useEffect(() => {
    if (!highlightedField) return
    const mark = document.querySelector('#original-text mark[data-source-evidence="true"]')
    mark?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [highlightedField])

  if (!selectedMessageId) {
    return (
      <section className="inspector" aria-label="消息详情">
        <div className="empty">
          <span className="empty-symbol"><Icon name={section === 'review' ? 'review' : 'inbox'} /></span>
          <strong>{section === 'review' ? '选择一条待复核原文' : '选择一条消息'}</strong>
          <p>原文、来源和处理记录会显示在这里。</p>
        </div>
      </section>
    )
  }

  if (detailLoading) {
    return (
      <section className="inspector" aria-label="消息详情" aria-busy="true">
        {backControl}
        <p className="small muted">正在读取原文…</p>
      </section>
    )
  }

  if (detailError || !detail) {
    return (
      <section className="inspector" aria-label="消息详情">
        {backControl}
        {detailError && <div className="banner" data-tone="danger" role="alert">{detailError}</div>}
      </section>
    )
  }

  const item = detail.item || null
  const candidate = detail.candidate?.item || null
  const channel = detail.sourceInfo?.channel || detail.source
  const isOwner = Boolean(userId && detail.ownerUserId === userId)
  const isTodo = item?.kind === 'todo'
  const isNotification = item?.kind === 'notification'
  const canProcessTodo = isOwner || canProcess
  const candidateEvidence = Array.isArray(detail.candidate?.evidence)
    ? detail.candidate.evidence
    : evidenceForItem(candidate)
  const canConfirmCandidate = Boolean(item && candidate && detail.candidate?.id
    && Array.isArray(detail.candidate?.reasons) && detail.candidate.reasons.length === 0)
  const reason = canConfirmCandidate ? null : reasonCopy[detail.reviewReason] || (detail.processingState === 'review_required' ? {
    title: '等待人工复核',
    detail: '原文已保存。请对照原文，填写可以确认的事项。',
    tone: 'warning',
  } : null)
  const displayTitle = item?.title || candidate?.title || detail.title || '等待人工整理'
  const previewItem = item || candidate || { title: displayTitle }
  const state = processingState(detail)
  const kind = previewItem?.kind
  const evidence = item ? evidenceForItem(item) : evidenceForItem(candidate, candidateEvidence)
  const itemFieldsToShow = itemFields(previewItem)
  const sourceFields = sourceDetails(detail, workspaceName, timeZone)
  const text = typeof detail.text === 'string' ? detail.text : ''
  const focusedEvidence = evidence
    .filter(entry => entry.field === highlightedField)
    .map(entry => evidenceOffset(text, entry))
    .find(Boolean)

  function renderField(field) {
    const found = evidence.find(entry => entry.field === field && entry.origin === 'source')
    const value = field === 'title' ? previewItem.title : previewItem[field]
    const hasManualEvidence = evidence.some(entry => entry.field === field && entry.origin === 'manual')
    const isHighlight = highlightedField === field && Boolean(evidenceOffset(text, found))
    const formattedValue = formatFieldValue(field, value, timeZone)
    const hint = hasManualEvidence ? '原整理依据' : '查看依据'
    return (
      <div className="evidence-row" key={field}>
        <dt>{fieldNames[field] || field}</dt>
        <dd className="evidence-value">
          <span>{formattedValue}</span>
          {hasManualEvidence && !queueSections.has(section) && <Chip>人工修订</Chip>}
          {found && evidenceOffset(text, found) && (
            <button
              className="quiet-link"
              type="button"
              aria-label={`${fieldNames[field] || field} · ${hint}`}
              aria-pressed={isHighlight}
              onClick={() => setHighlightedField(isHighlight ? '' : field)}
            >
              {hint}
            </button>
          )}
        </dd>
      </div>
    )
  }

  function renderActions() {
    const hasVisibleAction = canReview || (isTodo && canProcessTodo) || isNotification || isOwner
    if (!hasVisibleAction) {
      return <p className="small muted">只读共享事项。修订、处理和共享范围由所有者或获授权成员管理。</p>
    }
    return (
      <div className="inline actions">
        {isTodo && canProcessTodo && (
          <button
            className="button primary"
            type="button"
            data-testid="item-completion-toggle"
            onClick={onToggleCompletion}
            disabled={actionBusy}
          >
            {item.completionState === 'done' ? '重新打开' : '完成待办'}
          </button>
        )}
        {isNotification && (
          <button
            className={`button ${canReview ? 'primary' : 'secondary'}`}
            type="button"
            data-testid="notification-reading-toggle"
            onClick={onToggleReading}
            disabled={actionBusy}
          >
            {item.readAt ? '标记未读' : '标记已读'}
          </button>
        )}
        {canReview && (
          <button className={`button ${item ? 'secondary' : 'primary'}`} type="button" onClick={onOpenReview} disabled={actionBusy}>
            {item ? '修订字段' : '人工复核'}
          </button>
        )}
        {canReview && (
          <button className="button quiet" type="button" onClick={onRetryExtraction} disabled={actionBusy}>
            {detail.processingState === 'review_required' && !item ? '重试整理' : '重新整理'}
          </button>
        )}
        {isOwner && (
          <button className="button quiet" type="button" onClick={onToggleVisibility} disabled={actionBusy}>
            {detail.visibility === 'workspace' ? '设为仅自己可见' : '共享给工作区成员'}
          </button>
        )}
        {!readOnly && isOwner && !actionBusy && onDelete && (
          <MessageDeleteAction message={detail} title={displayTitle} onDelete={onDelete} />
        )}
        {isNotification && !canReview && <span className="small muted">已读状态只记录在当前成员名下</span>}
      </div>
    )
  }

  const stateChip = detail.processingState === 'review_required' && !item ? null : state
  const time = detail.sourceInfo?.receivedAt || detail.receivedAt

  return (
    <section className="inspector" data-record={detail.id} aria-label="消息详情" data-testid="message-detail">
      {backControl}
      <div className="inspector-top">
        <div className="inline">
          <Chip tone={detail.processingState === 'review_required' && !item ? 'amber' : 'gray'}>
            {kindNames[kind] || '待复核'}
          </Chip>
          {stateChip && <Chip tone={stateChip[1]}>{stateChip[0]}</Chip>}
          {detail.visibility === 'workspace' && <Chip tone="blue">工作区共享</Chip>}
        </div>
        <h2 className="inspector-title">{displayTitle}</h2>
        <p className="small muted">
          {sourceName(channel)} · {detail.sourceInfo?.conversationLabel || detail.sourceInfo?.sessionName || workspaceName || '工作区'} ·{' '}
          <time dateTime={time || undefined}>{displayTime(time, timeZone)}</time>
        </p>
        {!readOnly && renderActions()}
      </div>

      {reason && (
        <div className="banner" data-tone={reason.tone} role="status">
          <strong>{reason.title}</strong>
          {!readOnly && <p>{reason.detail}</p>}
        </div>
      )}
      {canConfirmCandidate && <CandidateRevision
        detail={detail}
        timeZone={timeZone}
        canReview={canReview}
        readOnly={readOnly}
        busy={actionBusy}
        onConfirm={onConfirmCandidate}
        onKeep={onKeepCurrent}
      />}
      {detail.attachmentState === 'unavailable' || detail.sourceInfo?.attachmentState === 'unavailable' ? (
        <div className="banner" data-tone="warning" role="status">附件不可用。已保存的文字仍可继续处理。</div>
      ) : null}
      {reviewNotice && <div className="toast" data-tone="success" role="status">{reviewNotice}</div>}
      {actionError && (
        <div className="banner" data-tone="danger" role="alert">
          {actionError}
        </div>
      )}

      <section className="highlight-box" aria-labelledby="original-title">
        <div className="highlight-head">
          <h3 id="original-title">消息原文</h3>
          {focusedEvidence && <span className="small muted" role="status">已定位{fieldNames[highlightedField] || highlightedField}的原文片段</span>}
        </div>
        <blockquote className="original-text" id="original-text">
          {focusedEvidence ? <>{text.slice(0, focusedEvidence.start)}<mark data-source-evidence="true">{focusedEvidence.quote}</mark>{text.slice(focusedEvidence.end)}</> : text}
        </blockquote>
        <details className="source-info">
          <summary>查看来源</summary>
          <dl>
            {sourceFields.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{label === '平台原文' && /^https?:\/\//iu.test(value)
                  ? <a href={value} target="_blank" rel="noreferrer">打开原文</a>
                  : value}</dd>
              </div>
            ))}
          </dl>
        </details>
      </section>

      <section aria-labelledby="evidence-title">
        <div className="evidence-head">
          <h3 id="evidence-title">{item ? '整理字段与依据' : '整理草案与依据'}</h3>
        </div>
        <dl className="evidence-table">
          {['title', ...itemFieldsToShow].map(renderField)}
        </dl>
      </section>

      <HistoryPanel detailId={detail.id} detailVersion={`${detail.version}:${item?.version ?? ''}:${item?.readAt ?? ''}`}
        workspaceId={workspaceId} userId={userId} timeZone={timeZone} apiPrefix={apiPrefix} />
    </section>
  )
}
