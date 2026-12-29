import React, { useEffect, useRef } from 'react'
import { formatDateTime } from './time.js'

const textSamples = [
  {
    label: '开发发布待办',
    text: '发布前请陈工在明天 18:00 前重跑构建，并确认结果',
  },
  {
    label: '个人预约日程',
    text: '预约已确认，2026 年 12 月 18 日 14:30 到服务大厅办理，预计半小时',
  },
  {
    label: '团队变更通知',
    text: '发布窗口调整为 12 月 18 日 21:00，请知悉',
  },
  {
    label: '时间含混待复核',
    text: '下周找一天去办，时间再定',
  },
]

const kindLabels = {
  todo: '待办',
  notification: '通知',
  schedule: '日程',
}

export function useNativeDialog(open, onCancel, contentKey) {
  const dialogRef = useRef(null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (open) {
      if (!dialog.open) dialog.showModal()
      const first = dialog.querySelector('[data-autofocus]:not(:disabled)') || dialog.querySelector('.dialog-close')
      first?.focus({ preventScroll: true })
      dialog.scrollTop = 0
    } else if (dialog.open) dialog.close()
  }, [open, contentKey])

  function cancel(event) {
    event.preventDefault()
    onCancel()
  }

  function clickBackdrop(event) {
    if (event.target === dialogRef.current) onCancel()
  }

  return { dialogRef, cancel, clickBackdrop }
}

function TextSampleButtons({ onSelect }) {
  return (
    <div className="inline demo-samples" aria-label="填入演示文本">
      {textSamples.map(sample => (
        <button
          key={sample.label}
          className="button secondary compact"
          type="button"
          onClick={() => onSelect(sample.text)}
        >
          {sample.label}
        </button>
      ))}
    </div>
  )
}

function receiptLabel(processingState) {
  return ({
    queued: '等待整理',
    extracting: '正在整理',
    review_required: '待复核',
    settled: '已确认',
  })[processingState] || '处理状态未知'
}

function receiptDescription(processingState) {
  return ({
    queued: '原文已收件，等待整理。',
    extracting: '原文已收件，正在整理。',
    review_required: '原文已保存，已加入待复核。',
    settled: '原文已收件，事项已确认。',
  })[processingState] || '原文已收件，请打开原文查看当前状态。'
}

function PendingReceiptAttempts({ attempts, activeAttempt, busy, onRetry }) {
  const pending = attempts.filter(attempt => (
    attempt.key !== activeAttempt?.key
      && (attempt.status === 'unknown' || attempt.status === 'not_received')
  ))
  if (!pending.length) return null

  return (
    <div className="stack" aria-label="需要确认的提交">
      {pending.map(attempt => {
        const text = attempt.body?.text || ''
        return (
          <div className="banner" key={attempt.key} data-tone={attempt.status === 'unknown' ? 'warning' : 'danger'}>
            <strong>{attempt.status === 'unknown' ? '收件结果未确认' : '未收件'}</strong>
            <p>{text.slice(0, 80)}{text.length > 80 ? '…' : ''}</p>
            {attempt.problem && <p className="small muted">{attempt.problem}</p>}
            <div className="inline">
              <button
                className="button secondary compact"
                type="button"
                data-testid="retry-pending-submission"
                onClick={() => onRetry(attempt)}
                disabled={busy || attempt.status === 'sending'}
              >
                重试同次提交
              </button>
            </div>
          </div>
        )
      })}
    </div>
  )
}

function MessageReceipt({ attempt, timeZone, workspaceName, busy, onRetry, onStartNew }) {
  const status = attempt?.status
  const processingState = attempt?.receipt?.processingState
  const reviewRequired = processingState === 'review_required'
  const title = reviewRequired ? '等待人工整理' : '原文已收件'

  if (status === 'sending') {
    return (
      <div className={`receipt-panel receipt-${status}`} aria-live="polite" role="status">
        <div className="banner" data-tone="info">
          <strong>正在提交原文</strong>
          <p>请稍候，工作台正在确认数据库回执。</p>
        </div>
      </div>
    )
  }

  if (status === 'received') {
    return (
      <div className="receipt-panel receipt-received" aria-live="polite" role="status">
        <section className="highlight-box stack" aria-label="入箱结果">
          <div><span className="chip" data-tone={reviewRequired ? 'amber' : 'blue'}>{receiptLabel(processingState)}</span></div>
          <strong>{title}</strong>
          <p className="small muted">{workspaceName} · 网页提交</p>
          {reviewRequired && <p className="small muted">等待人工复核</p>}
          <details className="source-info">
            <summary>{attempt.receipt?.duplicate ? '同次提交回执' : '收件回执'}</summary>
            <dl>
              <div><dt>入箱时间</dt><dd>{formatDateTime(attempt.receipt?.receivedAt, timeZone)}</dd></div>
              <div><dt>原文 ID</dt><dd>{attempt.receipt?.messageId}</dd></div>
            </dl>
          </details>
        </section>
      </div>
    )
  }

  if (status === 'unknown') {
    return (
      <div className="receipt-panel receipt-unknown" aria-live="polite" role="alert">
        <div className="banner" data-tone="warning">
          <strong>收件结果未确认</strong>
          <p>本次没有收到可确认的最终回执。较早尝试可能已经收件，正文和原请求键仍保留在当前工作区。</p>
          {attempt.problem && <p className="problem-detail">{attempt.problem}</p>}
          <div className="inline">
            <button
              className="button primary"
              type="button"
              data-testid="retry-same-submission"
              aria-label="重试同次提交"
              onClick={() => onRetry(attempt)}
              disabled={busy}
            >
              重试同次提交
            </button>
            <button className="button quiet" type="button" onClick={() => onStartNew(true)}>
              另开新提交
            </button>
          </div>
          <p className="small muted">另开新提交会使用新提交 ID。为避免重复原文，建议先重试同次提交。</p>
        </div>
      </div>
    )
  }

  if (status === 'not_received') {
    return (
      <div className="receipt-panel receipt-not_received" aria-live="polite" role="alert">
        <div className="banner" data-tone="danger">
          <strong>未收件</strong>
          <p>{attempt.problem || '服务端明确拒绝了本次提交，草稿仍保留在当前工作区。'}</p>
          <div className="inline">
            {attempt.retryable && (
              <button className="button primary" type="button" onClick={() => onRetry(attempt)} disabled={busy}>
                重试同次提交
              </button>
            )}
            <button className="button secondary" type="button" onClick={() => onStartNew(true)}>
              修改内容并使用新提交 ID
            </button>
          </div>
        </div>
      </div>
    )
  }

  return null
}

export function MessageComposer({
  open,
  draft,
  setDraft,
  attempts,
  activeAttempt,
  timeZone,
  busy,
  error,
  workspaceName,
  onClose,
  onSubmit,
  onRetry,
  onStartNew,
  onOpenReceipt,
}) {
  const status = activeAttempt?.status
  const { dialogRef, cancel, clickBackdrop } = useNativeDialog(open, onClose, status)
  const textBytes = new TextEncoder().encode(draft.text).length
  const received = status === 'received'
  const duplicate = activeAttempt?.receipt?.duplicate
  const title = received ? (duplicate ? '已确认同次提交' : '原文已收件') : '粘贴消息'
  const description = received
    ? (duplicate ? '同次提交已存在，已返回原收件回执。' : receiptDescription(activeAttempt.receipt.processingState))
    : `消息将提交到${workspaceName ?? ''}。保存原文后可在待复核中处理。`
  const change = key => event => setDraft(current => ({ ...current, [key]: event.target.value }))

  return (
    <dialog
      ref={dialogRef}
      className="dialog message-composer-dialog"
      aria-labelledby="composer-title"
      onCancel={cancel}
      onClick={clickBackdrop}
    >
      <header className="dialog-head">
        <div>
          <h2 id="composer-title">{title}</h2>
          <p>{description}</p>
        </div>
        <button className="button icon-only dialog-close" type="button" onClick={onClose} aria-label="关闭">
          <i className="ico ico-close" aria-hidden="true" />
        </button>
      </header>

      <div className="dialog-body">
        <PendingReceiptAttempts
          attempts={attempts}
          activeAttempt={activeAttempt}
          busy={busy}
          onRetry={onRetry}
        />

        {error && <div className="banner" data-tone="danger" role="alert">{error}</div>}

        {!activeAttempt && (
          <form id="paste-form" className="stack" data-testid="message-composer-form" onSubmit={onSubmit}>
            <label className="field" htmlFor="message-text">
              消息正文
              <textarea
                className="input"
                id="message-text"
                data-testid="message-text"
                aria-label="消息正文"
                name="text"
                rows={5}
                value={draft.text}
                onChange={change('text')}
                placeholder="粘贴一条已获准提交的文本"
                required
                data-autofocus="true"
              />
            </label>

            <TextSampleButtons onSelect={text => {
              setDraft(current => ({ ...current, text }))
              dialogRef.current?.querySelector('#message-text')?.focus()
            }} />

            {textBytes > 16_384 && <div className="banner" data-tone="danger" role="alert">消息正文超过 16 KiB 限额。</div>}

            <label className="field" htmlFor="message-occurred-at">
              原消息发送时间（选填）
              <input
                className="input"
                id="message-occurred-at"
                type="datetime-local"
                value={draft.occurredAtLocal}
                onChange={change('occurredAtLocal')}
              />
              <small>时区 {timeZone}。缺少原始时间时，相对日期需要复核。</small>
            </label>
          </form>
        )}

        {activeAttempt && (
          <MessageReceipt
            attempt={activeAttempt}
            timeZone={timeZone}
            workspaceName={workspaceName}
            busy={busy}
            onRetry={onRetry}
            onStartNew={onStartNew}
          />
        )}
      </div>
      {!activeAttempt && <footer className="dialog-footer">
        <button className="button quiet" type="button" onClick={onClose}>取消</button>
        <button className="button primary" type="submit" form="paste-form" data-testid="submit-message"
          disabled={busy || textBytes > 16_384}>保存原文</button>
      </footer>}
      {received && <footer className="dialog-footer">
        <button className="button secondary" type="button" onClick={() => onRetry(activeAttempt)} disabled={busy}>重试同次提交</button>
        <button className="button primary" type="button" onClick={() => onOpenReceipt(activeAttempt.receipt.messageId)}>查看原文</button>
      </footer>}
    </dialog>
  )
}

function setReviewField(setForm, key, value, touchedKey) {
  setForm(previous => ({
    ...previous,
    [key]: value,
    ...(touchedKey ? { [touchedKey]: true } : {}),
  }))
}

export function ReviewDialog({
  open,
  detail,
  form,
  setForm,
  timeZone,
  busy,
  onSubmit,
  onCancel,
  attempt,
  error,
  onRetryAttempt,
  onEditAttempt,
}) {
  const { dialogRef, cancel, clickBackdrop } = useNativeDialog(open, onCancel, detail?.id)
  if (!detail) return null

  const isEditing = Boolean(detail.item)
  const locked = busy || attempt?.status === 'unknown' || attempt?.status === 'sending'
  const update = key => event => setReviewField(setForm, key, event.target.value)
  const ActionInput = /[\r\n]/u.test(detail.item?.action || '') ? 'textarea' : 'input'

  return (
    <dialog
      ref={dialogRef}
      className="dialog review-dialog"
      aria-labelledby="review-dialog-title"
      onCancel={cancel}
      onClick={clickBackdrop}
    >
      <header className="dialog-head">
        <div>
          <h2 id="review-dialog-title">{isEditing ? '修订字段' : '人工复核'}</h2>
          <p>填写能够确认的字段。时间按 {timeZone} 展示。</p>
        </div>
        <button className="button icon-only dialog-close" type="button" onClick={onCancel} aria-label="关闭">
          <i className="ico ico-close" aria-hidden="true" />
        </button>
      </header>

      <div className="dialog-body">
        {error && <div className="banner" data-tone="danger" role="alert">{error}</div>}

        {attempt?.status === 'unknown' && (
          <div className="banner" data-tone="warning" role="alert">
            <strong>确认结果未确认</strong>
            <p>原确认可能已经保存。请先使用相同提交 ID 重试，或确认后放弃本次结果再继续编辑。</p>
            <div className="inline">
              <button
                className="button secondary"
                type="button"
                onClick={onRetryAttempt}
                disabled={busy}
              >
                重试同次确认
              </button>
              <button className="button quiet" type="button" onClick={onEditAttempt}>
                继续编辑
              </button>
            </div>
          </div>
        )}

        <section className="highlight-box" aria-label="消息原文">
          <p className="small muted quote-note">消息原文</p>
          <blockquote className="original-text">{detail.text}</blockquote>
        </section>

        <form id="edit-form" className="stack" data-testid="manual-review-form" onSubmit={onSubmit}>
          <div className="field-grid">
            <label className="field" htmlFor="review-title">
              标题
              <input
                className="input"
                id="review-title"
                value={form.title}
                onChange={update('title')}
                required
                disabled={locked}
                data-autofocus="true"
              />
            </label>
            <label className="field" htmlFor="review-kind">
              事项类别
              <select className="input" id="review-kind" value={form.kind} onChange={update('kind')} disabled={locked}>
                {Object.entries(kindLabels).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
              </select>
            </label>
          </div>

          {form.kind === 'todo' && (
            <div className="field-grid">
              <label className="field field-full" htmlFor="review-action">
                动作
                <ActionInput
                  className="input"
                  id="review-action"
                  value={form.action}
                  onChange={update('action')}
                  required
                  disabled={locked}
                />
              </label>
              <label className="field" htmlFor="review-assignee">
                负责人
                <input
                  className="input"
                  id="review-assignee"
                  value={form.assigneeName}
                  onChange={event => setReviewField(setForm, 'assigneeName', event.target.value, 'assigneeTouched')}
                  disabled={locked}
                />
              </label>
              <label className="field" htmlFor="review-due-at">
                截止时间
                <input
                  className="input"
                  id="review-due-at"
                  type="datetime-local"
                  value={form.dueAtLocal}
                  onChange={event => setReviewField(setForm, 'dueAtLocal', event.target.value, 'dueAtTouched')}
                  disabled={locked}
                />
              </label>
            </div>
          )}

          {form.kind === 'notification' && (
            <div className="field-grid">
              <label className="field field-full" htmlFor="review-summary">
                通知内容
                <textarea
                  className="input"
                  id="review-summary"
                  rows={3}
                  value={form.summary}
                  onChange={update('summary')}
                  required
                  disabled={locked}
                />
              </label>
              <label className="field" htmlFor="review-priority">
                优先级
                <select className="input" id="review-priority" value={form.priority} onChange={update('priority')} disabled={locked}>
                  <option value="">未指定</option>
                  <option value="P0">P0</option>
                  <option value="P1">P1</option>
                  <option value="P2">P2</option>
                  <option value="P3">P3</option>
                </select>
              </label>
            </div>
          )}

          {form.kind === 'schedule' && (
            <div className="field-grid">
              <label className="field" htmlFor="review-start-at">
                开始时间
                <input
                  className="input"
                  id="review-start-at"
                  type="datetime-local"
                  value={form.startAtLocal}
                  onChange={event => setReviewField(setForm, 'startAtLocal', event.target.value, 'startAtTouched')}
                  required
                  disabled={locked}
                />
              </label>
              <label className="field" htmlFor="review-end-at">
                结束时间
                <input
                  className="input"
                  id="review-end-at"
                  type="datetime-local"
                  value={form.endAtLocal}
                  onChange={event => setReviewField(setForm, 'endAtLocal', event.target.value, 'endAtTouched')}
                  disabled={locked}
                />
              </label>
              <label className="field field-full" htmlFor="review-schedule-summary">
                摘要（可选）
                <textarea
                  className="input"
                  id="review-schedule-summary"
                  rows={2}
                  value={form.summary}
                  onChange={update('summary')}
                  disabled={locked}
                />
              </label>
            </div>
          )}

        </form>
      </div>
      <footer className="dialog-footer">
        <button className="button quiet" type="button" onClick={onCancel}>取消</button>
        <button className="button primary" type="submit" form="edit-form" data-testid="submit-review" disabled={locked}>
          {busy ? '正在保存…' : isEditing ? '保存修订' : '确认并整理'}
        </button>
      </footer>
    </dialog>
  )
}
