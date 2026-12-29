import React, { useId, useRef, useState } from 'react'
import { useNativeDialog } from './dialogs.jsx'

export function MessageDeleteAction({ message, title, onDelete }) {
  const titleId = useId()
  const descriptionId = useId()
  const [target, setTarget] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const pending = useRef(false)
  const trigger = useRef(null)
  const { dialogRef, cancel, clickBackdrop } = useNativeDialog(Boolean(target), close)

  function open() {
    setError(null)
    setTarget({ message, title })
  }

  function close() {
    if (pending.current) return
    dialogRef.current?.close()
    setTarget(null)
    trigger.current?.focus({ preventScroll: true })
  }

  async function confirm() {
    if (!target || pending.current) return
    pending.current = true
    setBusy(true)
    setError(null)
    try {
      await onDelete(target.message, target.title)
      setTarget(null)
    } catch (caught) {
      setError(caught)
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  const stale = error?.code === 'VERSION_CONFLICT'
  return <>
    <button ref={trigger} className="button danger compact message-delete-trigger" type="button" onClick={open}>删除</button>
    <dialog ref={dialogRef} className="dialog message-delete-dialog" aria-labelledby={titleId}
      aria-describedby={descriptionId} aria-busy={busy} onCancel={cancel} onClick={clickBackdrop}>
      <header className="dialog-head"><h2 id={titleId}>删除消息</h2></header>
      <div className="dialog-body">
        <p className="message-delete-title">{target?.title || '未命名消息'}</p>
        <p id={descriptionId} className="message-delete-consequence">原文、整理结果和处理记录将从当前工作区移除。</p>
        {error && <p className="banner" data-tone="danger" role="alert">
          {stale ? '消息已更新。请关闭对话框，核对最新内容后再删除。'
            : error.detail || error.message || '删除暂未完成，请重试。'}
        </p>}
      </div>
      <footer className="dialog-footer">
        <button className="button secondary" type="button" data-autofocus disabled={busy} onClick={close}>取消</button>
        <button className="button danger" type="button" onClick={confirm} disabled={busy || stale}>
          {busy ? '正在删除…' : '删除消息'}
        </button>
      </footer>
    </dialog>
  </>
}
