import React, { useEffect, useRef, useState } from 'react'
import { createRequestKey, errorHasKnownNoWrite } from './api.js'
import { useNativeDialog } from './dialogs.jsx'
import { workspaceTimeZones } from './time.js'
import { Icon } from './workbench.jsx'
import { WorkbenchSelect } from './workbench-select.jsx'

export function WorkspaceMenu({ workspace, workspaces, canCreate, onSelect, onCreate, describeError }) {
  const [expanded, setExpanded] = useState(false)
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [timeZone, setTimeZone] = useState('Asia/Shanghai')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const menuRef = useRef(null)
  const triggerRef = useRef(null)
  const attemptRef = useRef(null)
  const submitting = useRef(false)
  const validName = Boolean(name.trim()) && [...name.trim()].length <= 40

  const closeCreate = () => {
    if (!submitting.current) setCreating(false)
  }
  const { dialogRef, cancel, clickBackdrop } = useNativeDialog(creating, closeCreate)

  useEffect(() => {
    if (!expanded) return undefined
    const outside = event => {
      if (!menuRef.current?.contains(event.target)) setExpanded(false)
    }
    const escape = event => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setExpanded(false)
      triggerRef.current?.focus()
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [expanded])

  function openCreate() {
    triggerRef.current?.focus()
    setExpanded(false)
    setError('')
    setCreating(true)
  }

  async function submit(event) {
    event.preventDefault()
    if (submitting.current || !canCreate || !validName) return
    const body = { name: name.trim(), timeZone }
    if (attemptRef.current?.name !== body.name || attemptRef.current.timeZone !== timeZone) {
      attemptRef.current = { ...body, key: createRequestKey() }
    }
    submitting.current = true
    setBusy(true)
    setError('')
    try {
      await onCreate(body, attemptRef.current.key)
      attemptRef.current = null
      setName('')
      setCreating(false)
    } catch (failure) {
      if (errorHasKnownNoWrite(failure)) attemptRef.current = null
      setError(describeError(failure))
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  return (
    <div className="workspace-menu" ref={menuRef}>
      <button type="button" className="workgroup-control workspace-menu-trigger" ref={triggerRef}
        aria-controls="workspace-options" aria-expanded={expanded} aria-label={'当前工作区：' + (workspace?.name || '暂无工作区')}
        onClick={() => setExpanded(value => !value)}>
        {workspace && <span className="workspace-mark" aria-hidden="true" data-initial={[...workspace.name][0]} />}
        <span className="workspace-menu-name">{workspace?.name || '暂无工作区'}</span>
        <Icon name="right" />
      </button>
      <div id="workspace-options" className="workspace-options" hidden={!expanded}>
        {workspaces.length > 0 && <ul aria-label="可访问的工作区">
          {workspaces.map(space => <li key={space.id}>
            <button type="button" aria-current={space.id === workspace?.id ? 'true' : undefined}
              onClick={() => {
                setExpanded(false)
                triggerRef.current?.focus()
                onSelect(space.id)
              }}>
              <span>{space.name}</span>
              {space.id === workspace?.id && <span className="workspace-current">当前</span>}
            </button>
          </li>)}
        </ul>}
        {!workspaces.length && <p className="workspace-options-empty">尚无可访问的工作区</p>}
        {canCreate && <div className="workspace-menu-actions">
          <button type="button" onClick={openCreate}><Icon name="plus" />新建工作区</button>
        </div>}
      </div>
      <dialog className="dialog workspace-create" ref={dialogRef} aria-labelledby="workspace-create-title"
        onCancel={cancel} onClick={clickBackdrop}>
        <form onSubmit={submit}>
          <header className="dialog-head">
            <h2 id="workspace-create-title">新建工作区</h2>
            <button type="button" className="button icon-only dialog-close" aria-label="关闭"
              disabled={busy} onClick={closeCreate}><Icon name="close" /></button>
          </header>
          <div className="dialog-body">
            <label className="field" htmlFor="create-workspace-name"><span>工作区名称</span>
              <input id="create-workspace-name" className="input" data-autofocus required autoComplete="off"
                maxLength={80} value={name} disabled={busy} onChange={event => setName(event.target.value)} />
            </label>
            {[...name.trim()].length > 40 && <p className="small muted">名称最多 40 个字符。</p>}
            <label className="field" htmlFor="create-workspace-zone"><span>时区</span>
              <WorkbenchSelect id="create-workspace-zone" className="input" value={timeZone} disabled={busy}
                onChange={event => setTimeZone(event.target.value)}>
                {workspaceTimeZones.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </WorkbenchSelect>
            </label>
            {error && <p className="banner" data-tone="danger" role="alert">{error}</p>}
          </div>
          <footer className="dialog-footer">
            <button type="button" className="button secondary" disabled={busy} onClick={closeCreate}>取消</button>
            <button type="submit" className="button primary" disabled={!validName || busy}>
              {busy ? '正在创建…' : '创建并进入'}
            </button>
          </footer>
        </form>
      </dialog>
    </div>
  )
}
