import React, { useEffect, useState } from 'react'
import { useNativeDialog } from './dialogs.jsx'

function DialogHeader({ title, copy, onClose, canClose, focusTitle }) {
  return (
    <header className="dialog-head">
      <div>
        <h2 id="workspace-data-dialog-title" tabIndex={focusTitle ? -1 : undefined} data-autofocus={focusTitle || undefined}>{title}</h2>
        <p>{copy}</p>
      </div>
      <button
        className="button icon-only dialog-close"
        type="button"
        onClick={onClose}
        aria-label="关闭"
        disabled={!canClose}
      >
        <i className="ico ico-close" aria-hidden="true" />
      </button>
    </header>
  )
}

function Feedback({ feedback }) {
  if (!feedback?.message) return <div id="workspace-data-dialog-feedback" aria-live="polite" />
  return (
    <div id="workspace-data-dialog-feedback" aria-live="polite">
      <div className="banner" data-tone={feedback.tone} role={feedback.tone === 'danger' ? 'alert' : 'status'}>
        {feedback.message}
      </div>
    </div>
  )
}

function PurgeResult({ operation }) {
  const result = operation?.result
  const counts = result?.counts
  if (!result || !counts) return null

  const summary = [
    ['rawMessages', '条原文'],
    ['candidates', '份草案'],
    ['items', '项事项'],
    ['disclosures', '条群披露'],
    ['pendingDeliveries', '条待发回复'],
    ['exportFiles', '份暂存导出'],
  ]

  return (
    <>
      <div className="banner" data-tone="success" role="status">工作区业务数据已清除。</div>
      <div className="p507-result-counts" aria-label="清除数量">
        {summary.map(([key, label]) => (
          <div key={key}>
            <strong className="numbers">{counts[key]}</strong>
            <span>{label}</span>
          </div>
        ))}
      </div>
      <p className="small muted">成员和连接设置已保留。</p>
      {result.backupReviewRequired
        ? <div className="banner" data-tone="warning" role="status">有历史备份待核对。恢复前须重新应用本次清除记录。</div>
        : <div className="banner" data-tone="success" role="status">没有待核对的历史备份。</div>}
    </>
  )
}

export function WorkspaceDataDialog({
  mode,
  workspace,
  operation,
  busy,
  canClose,
  feedback,
  canRetry,
  retryLabel,
  onClose,
  onConfirm,
  onRetry,
  onDownload,
}) {
  const [password, setPassword] = useState('')
  const [confirmName, setConfirmName] = useState('')
  const [localFeedback, setLocalFeedback] = useState(null)
  const open = mode !== null
  const formMode = mode === 'export' || mode === 'purge'
  const isPurge = mode === 'purge'
  const isRunning = mode === 'export-running' || mode === 'purge-running'
  const isExportReady = mode === 'export-ready'
  const isPurgeResult = mode === 'purge-result'
  const workspaceName = workspace?.name || ''

  useEffect(() => {
    if (!open) {
      setPassword('')
      setConfirmName('')
      setLocalFeedback(null)
    }
  }, [open])

  const close = () => {
    if (canClose) onClose?.()
  }
  const { dialogRef, cancel, clickBackdrop } = useNativeDialog(open, close, mode)

  useEffect(() => {
    if (formMode && !busy && feedback?.field === 'password') {
      dialogRef.current?.querySelector('#confirmation-password')?.focus({ preventScroll: true })
    }
  }, [busy, dialogRef, feedback, formMode])

  function submit(event) {
    event.preventDefault()
    if (busy) return

    const passwordInput = dialogRef.current?.querySelector('#confirmation-password')
    const nameInput = dialogRef.current?.querySelector('#confirm-workspace-name')

    if (isPurge && confirmName !== workspaceName) {
      setLocalFeedback({ tone: 'danger', field: 'confirmName', message: confirmName
        ? '工作区名称不一致，请核对完整名称后重试。' : '请输入完整工作区名称。' })
      nameInput?.focus({ preventScroll: true })
      return
    }
    if (!password || [...password].length > 128) {
      setLocalFeedback({ tone: 'danger', field: 'password', message: '请输入登录口令（最多 128 个字符）。' })
      passwordInput?.focus({ preventScroll: true })
      return
    }

    setLocalFeedback(null)
    setPassword('')
    onConfirm?.({ password, confirmName: isPurge ? confirmName : '' })
  }

  const shownFeedback = localFeedback || feedback
  let title = ''
  let description = workspaceName
  if (mode === 'export') title = '导出可查看记录'
  if (mode === 'purge') title = '清除工作区数据'
  if (mode === 'export-running') title = '正在生成导出'
  if (mode === 'purge-running') title = '正在清除工作区数据'
  if (isExportReady) {
    title = '导出已生成'
    description = '15 分钟内可领取 JSON。'
  }
  if (isPurgeResult) {
    title = '清除完成'
    description = operation?.result?.auditId != null
      ? `${workspaceName} · 审计编号 ${operation.result.auditId}`
      : workspaceName
  }

  return (
    <dialog
      ref={dialogRef}
      className="dialog p507-dialog"
      aria-labelledby="workspace-data-dialog-title"
      aria-busy={busy ? 'true' : 'false'}
      onCancel={cancel}
      onClick={clickBackdrop}
    >
      {open && <>
        <DialogHeader title={title} copy={description} onClose={close} canClose={canClose} focusTitle={isRunning} />

        {formMode && <form className="dialog-body" noValidate onSubmit={submit}>
          {isPurge ? (
            <section className="p507-confirm-box">
              <strong>清除范围</strong>
              <p>原文、草案、事项、证据、群披露、关联任务、待发回复和暂存导出。</p>
              <p>保留工作区、成员和连接设置。必要审计及防重放摘要按期限保留。</p>
            </section>
          ) : (
            <div className="p507-confirm-box">
              <strong>本人可读记录</strong>
              <p>包含原文、事项、候选与历史；群披露按当前权限导出。</p>
            </div>
          )}

          {isPurge && <label className="field" htmlFor="confirm-workspace-name">
            输入完整工作区名称
            <input
              className="input"
              id="confirm-workspace-name"
              name="confirmName"
              type="text"
              autoComplete="off"
              value={confirmName}
              onChange={event => {
                setConfirmName(event.target.value)
                setLocalFeedback(null)
              }}
              aria-describedby="confirm-workspace-name-help workspace-data-dialog-feedback"
              aria-invalid={shownFeedback?.field === 'confirmName'}
              required
              disabled={busy}
              data-autofocus="true"
            />
            <small id="confirm-workspace-name-help">须与「{workspaceName}」完全一致。</small>
          </label>}

          <label className="field" htmlFor="confirmation-password">
            登录口令
            <input
              className="input"
              id="confirmation-password"
              name="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={event => {
                setPassword(event.target.value)
                setLocalFeedback(null)
              }}
              aria-describedby="confirmation-password-help workspace-data-dialog-feedback"
              aria-invalid={shownFeedback?.field === 'password' && !password}
              required
              disabled={busy}
              data-autofocus={isPurge ? undefined : 'true'}
            />
            <small id="confirmation-password-help">用于确认本次操作。</small>
          </label>

          {isPurge && <p className="small muted">确认凭证仅用于本次操作。提交后显示处理结果和审计编号。</p>}
          <Feedback feedback={shownFeedback} />
          <footer className="dialog-footer">
            <button className="button quiet" type="button" onClick={close} disabled={busy}>取消</button>
            <button className={`button ${isPurge ? 'danger' : 'primary'}`} type="submit" disabled={busy}>
              {busy ? '正在提交…' : isPurge ? '确认清除' : '验证并生成'}
            </button>
          </footer>
        </form>}

        {isRunning && <>
          <div className="dialog-body">
            {busy && <div className="banner" role="status">
              {mode === 'purge-running' ? '正在处理，请稍候。' : '正在生成导出文件，请稍候。'}
            </div>}
            <Feedback feedback={shownFeedback} />
          </div>
          <footer className="dialog-footer">
            {canRetry && <button className="button secondary" type="button" onClick={onRetry} disabled={busy}>
              {retryLabel}
            </button>}
            <button className="button quiet" type="button" onClick={close} disabled={!canClose}>
              {mode === 'purge-running' ? '稍后查看' : '稍后领取'}
            </button>
          </footer>
        </>}

        {isExportReady && <>
          <div className="dialog-body">
            <p className="small muted">{Number.isSafeInteger(operation?.result?.recordCount)
              ? `${operation.result.recordCount} 条本人可读记录`
              : '本人可读记录'}</p>
            <Feedback feedback={shownFeedback} />
          </div>
          <footer className="dialog-footer">
            <button className="button quiet" type="button" onClick={close} disabled={busy}>稍后领取</button>
            <button className="button primary" type="button" onClick={onDownload} disabled={busy || !onDownload}>
              下载 JSON
            </button>
          </footer>
        </>}

        {isPurgeResult && <>
          <div className="dialog-body">
            <PurgeResult operation={operation} />
            <Feedback feedback={shownFeedback} />
          </div>
          <footer className="dialog-footer">
            <button className="button primary" type="button" onClick={close} disabled={busy}>返回工作区设置</button>
          </footer>
        </>}
      </>}
    </dialog>
  )
}
