import React, { useEffect, useId, useRef, useState } from 'react'
import { listAll, requestJson, workspacePath } from './api.js'
import { Icon } from './workbench.jsx'

const permissions = [
  { key: 'allowIntake', column: '收件', label: '允许收件', help: '接收群成员主动 @ 机器人提交的消息。' },
  { key: 'allowQuery', column: '查询', label: '允许查询', help: '允许群成员主动 @ 机器人查询待办或日程。' },
  { key: 'allowReply', column: '回复', label: '允许回复', help: '允许机器人向该群发送回复。' },
]

function permissionValues(group) {
  return Object.fromEntries(permissions.map(({ key }) => [key, Boolean(group?.[key])]))
}

export function ConnectionGroupsPage({
  workspaceId,
  connectionId,
  connection = null,
  connectionStatusView = null,
  connectionLoading = false,
  connectionError = '',
  canManage = false,
  csrfToken,
  describeError,
  onBack = () => {},
  onConnectionsChanged = () => {},
}) {
  const path = workspacePath(workspaceId, `/connections/${encodeURIComponent(connectionId)}/conversations`)
  const pathRef = useRef(path)
  pathRef.current = path
  const [revision, setRevision] = useState(0)
  const [list, setList] = useState({ path: '', items: [], loading: true, error: '' })
  const [editing, setEditing] = useState(null)
  const [draft, setDraft] = useState(permissionValues(null))
  const [saving, setSaving] = useState(false)
  const [dialogError, setDialogError] = useState('')
  const [feedback, setFeedback] = useState(null)
  const dialog = useRef(null)
  const title = useRef(null)
  const replyInput = useRef(null)
  const savingRef = useRef(false)
  const returnFocusId = useRef(null)
  const editButtons = useRef(new Map())
  const idPrefix = useId().replaceAll(':', '')
  const titleId = `permissions-title-${idPrefix}`
  const descriptionId = `permissions-description-${idPrefix}`
  const formId = `permissions-form-${idPrefix}`

  const canReadGroups = canManage && !connectionLoading && !connectionError
    && connection?.channel === 'wecom'
  const canEditGroups = canReadGroups && !['revoking', 'revoked'].includes(connection?.status)

  useEffect(() => () => {
    if (pathRef.current === path) pathRef.current = ''
  }, [path])

  useEffect(() => {
    if (!canReadGroups) {
      setList({ path, items: [], loading: false, error: '' })
      return undefined
    }

    const controller = new AbortController()
    let active = true
    setList(previous => ({
      path,
      items: previous.path === path ? previous.items : [],
      loading: true,
      error: '',
    }))

    async function read() {
      try {
        const conversations = await listAll(path, { signal: controller.signal })
        if (!active || controller.signal.aborted || pathRef.current !== path) return
        setList({ path, items: conversations.filter(item => item.type === 'group'), loading: false, error: '' })
      } catch (error) {
        if (active && !controller.signal.aborted && pathRef.current === path) {
          setList({ path, items: [], loading: false, error: describeError(error) })
        }
      }
    }

    void read()
    return () => {
      active = false
      controller.abort()
    }
  }, [path, canReadGroups, revision, describeError])

  useEffect(() => {
    const element = dialog.current
    if (!element) return
    if (editing && !element.open) {
      element.showModal()
      element.querySelector('.permissions-cancel')?.focus()
    } else if (!editing && element.open) {
      element.close()
      const id = returnFocusId.current
      returnFocusId.current = null
      if (id) editButtons.current.get(id)?.focus()
    }
  }, [editing])

  useEffect(() => {
    title.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    if (!feedback?.toast) return undefined
    const currentFeedback = feedback
    const timer = window.setTimeout(() => {
      setFeedback(current => current === currentFeedback ? null : current)
    }, 4_200)
    return () => window.clearTimeout(timer)
  }, [feedback])

  useEffect(() => {
    if (!editing) return
    setDraft(permissionValues(editing))
    setDialogError('')
  }, [editing])

  const visibleList = list.path === path ? list : { path, items: [], loading: true, error: '' }
  const queryNeedsReply = Boolean(draft.allowQuery && !draft.allowReply)
  const replyValidationShown = dialogError === '允许查询时需要同时允许回复。'
  const unchanged = Boolean(editing) && permissions.every(({ key }) => Boolean(editing[key]) === draft[key])

  function refreshGroups() {
    setList(previous => ({
      path,
      items: previous.path === path ? previous.items : [],
      loading: true,
      error: '',
    }))
    setRevision(value => value + 1)
  }

  function refreshEverything() {
    refreshGroups()
    onConnectionsChanged()
  }

  function openEditor(group, event) {
    if (!canEditGroups || visibleList.loading || savingRef.current) return
    returnFocusId.current = group.id
    event.currentTarget?.blur()
    setFeedback(null)
    setDraft(permissionValues(group))
    setDialogError('')
    setEditing(group)
  }

  function closeEditor() {
    if (!savingRef.current) setEditing(null)
  }

  function updatePermission(key, value) {
    setDraft(previous => ({ ...previous, [key]: value }))
    setDialogError('')
  }

  async function savePermissions(event) {
    event.preventDefault()
    if (!editing || !canEditGroups || savingRef.current || unchanged) return
    if (queryNeedsReply) {
      setDialogError('允许查询时需要同时允许回复。')
      replyInput.current?.focus()
      return
    }

    const submittedPath = path
    const submittedGroup = editing
    savingRef.current = true
    setSaving(true)
    setDialogError('')

    try {
      const { data } = await requestJson(
        `${submittedPath}/${encodeURIComponent(submittedGroup.id)}`,
        {
          method: 'PUT',
          body: {
            expectedVersion: submittedGroup.version,
            allowIntake: draft.allowIntake,
            allowQuery: draft.allowQuery,
            allowReply: draft.allowReply,
          },
          csrfToken,
        },
      )
      onConnectionsChanged()
      if (pathRef.current !== submittedPath) return
      setList(previous => previous.path === submittedPath ? {
        ...previous,
        items: previous.items.map(group => group.id === data.id ? data : group),
      } : previous)
      setFeedback({ tone: 'success', toast: true, message: `「${data.label || submittedGroup.label}」的权限已保存。` })
      setEditing(null)
    } catch (error) {
      if (error?.code === 'VERSION_CONFLICT') {
        onConnectionsChanged()
        if (pathRef.current !== submittedPath) return
        returnFocusId.current = submittedGroup.id
        setEditing(null)
        setFeedback({
          tone: 'warning',
          message: '权限已被其他操作更新。请核对重新读取的群聊和连接状态，再重新编辑。',
          canRefresh: true,
        })
        refreshGroups()
      } else {
        if (pathRef.current !== submittedPath) return
        if (error?.status === 404) {
          setEditing(null)
          setFeedback({
            tone: 'warning',
            message: '此群聊或连接已不存在。已重新读取群聊和连接状态。',
            canRefresh: true,
          })
          refreshEverything()
        } else {
          setDialogError(describeError(error))
        }
      }
    } finally {
      if (pathRef.current === submittedPath) {
        savingRef.current = false
        setSaving(false)
      }
    }
  }

  function groupTable() {
    if (visibleList.loading && !visibleList.items.length) {
      return <p className="groups-empty" role="status">正在读取已登记群聊…</p>
    }
    if (visibleList.error) {
      return <div className="banner groups-empty" data-tone="danger" role="alert">
        <p>无法读取群聊。{visibleList.error}</p>
        <button type="button" className="button secondary compact" onClick={refreshGroups}>重新读取</button>
      </div>
    }
    if (visibleList.items.length === 0) return <p className="groups-empty">当前连接下暂无已登记群聊。</p>

    return <table className="groups-table" role="table" aria-label="已登记群聊权限" aria-busy={visibleList.loading}>
      <thead role="rowgroup"><tr role="row">
        <th scope="col" role="columnheader">群聊名称</th>
        {permissions.map(({ key, column }) => <th scope="col" role="columnheader" key={key}>{column}</th>)}
        <th scope="col" role="columnheader" className="group-action">操作</th>
      </tr></thead>
      <tbody role="rowgroup">
        {visibleList.items.map(group => <tr role="row" key={group.id} data-conversation-id={group.id}>
          <th scope="row" role="rowheader"><div className="group-name">
            <span className="group-icon" aria-hidden="true"><Icon name="chat" /></span>{group.label}
          </div></th>
          {permissions.map(({ key, column }) => {
            const allowed = Boolean(group[key])
            return <td role="cell" className="group-permission" key={key}>
              <span className="permission-column" aria-hidden="true">{column}</span>
              <span className="chip" data-tone={allowed ? 'green' : 'gray'}>{allowed ? '已允许' : '已关闭'}</span>
            </td>
          })}
          <td role="cell" className="group-action">
            {canEditGroups ? <button type="button" className="button secondary compact"
              ref={element => {
                if (element) editButtons.current.set(group.id, element)
                else editButtons.current.delete(group.id)
              }}
              disabled={visibleList.loading || saving}
              onClick={event => openEditor(group, event)}
              aria-label={`编辑权限 · ${group.label}`}>编辑权限</button>
              : <span className="small muted">只读</span>}
          </td>
        </tr>)}
      </tbody>
    </table>
  }

  return <div className="channels-page groups-page">
    <button className="button quiet compact groups-back" type="button" onClick={onBack}>
      <span aria-hidden="true">←</span>返回渠道连接
    </button>
    <header className="page-heading">
      <div><h2 className="interface-section-title" ref={title} tabIndex={-1}>已登记群聊</h2>
        <p>查看该企微连接下的群聊，并管理收件、查询和回复权限。</p></div>
    </header>

    {feedback?.toast ? <div id="group-feedback" className="toast" data-tone={feedback.tone}
      role="status" aria-live="polite" aria-atomic="true">
      <span className="toast-message">{feedback.message}</span>
      <button type="button" className="toast-close" aria-label="关闭提示" onClick={() => setFeedback(null)}><Icon name="close" /></button>
    </div> : feedback && <div className="banner groups-feedback" data-tone={feedback.tone} role="alert" aria-live="assertive">
      <span>{feedback.message}</span>
      {feedback.canRefresh && <button type="button" className="button secondary compact" onClick={refreshEverything}>重新读取</button>}
    </div>}

    {connectionError && <div className="banner" data-tone="danger" role="alert">
      <p>无法确认当前连接。{connectionError}</p>
      <button type="button" className="button secondary compact" onClick={onConnectionsChanged}>重新读取</button>
    </div>}

    {connectionLoading ? <p className="panel groups-empty" role="status">正在读取连接状态…</p>
      : !connection || connection.channel !== 'wecom' ? <p className="panel groups-empty">当前工作区没有此企业微信连接，或该连接已不可访问。</p>
        : <section className="panel groups-panel" aria-labelledby="groups-connection-title" aria-busy={visibleList.loading}>
          <header className="groups-panel-head">
            <span className="channel-card-icon" aria-hidden="true"><Icon name="chat" /></span>
            <div><h2 id="groups-connection-title">{connection.label}</h2>
              <p className="small muted">{!canManage ? '群聊权限需要连接管理权限'
                : visibleList.loading && !visibleList.items.length ? '正在读取已登记群聊…'
                  : `${visibleList.items.length} 个已登记群聊`}</p></div>
            {connectionStatusView}
          </header>
          {connection.status === 'disabled' && <p className="banner groups-note" data-tone="info">连接已停用。可先保存群聊权限，启用连接后生效。</p>}
          {connection.status === 'expired' && <p className="banner groups-note" data-tone="warning">连接授权已过期。重新授权后可使用已保存的群聊权限。</p>}
          {!canManage ? <p className="banner groups-note" data-tone="warning">查看已登记群聊和修改权限需要连接管理权限。</p>
            : <>
              {['revoking', 'revoked'].includes(connection.status) && <p className="banner groups-note" data-tone="warning">此连接正在撤回或已撤回，权限仅供查看。</p>}
              {connectionError ? null : canReadGroups ? groupTable() : <p className="groups-empty" role="status">正在确认连接状态…</p>}
            </>}
        </section>}

    <dialog className="dialog" ref={dialog} aria-labelledby={titleId} aria-describedby={descriptionId}
      onClick={event => { if (event.target === event.currentTarget && !savingRef.current) closeEditor() }}
      onCancel={event => { event.preventDefault(); closeEditor() }}>
      {editing && <>
        <header className="dialog-head">
          <div><h2 id={titleId}>编辑群聊权限</h2>
            <p id={descriptionId}>{editing.label} · 企业微信智能机器人</p>
            {saving && <p className="small muted" role="status">正在保存群聊权限…</p>}
          </div>
          <button type="button" className="button icon-only dialog-close" aria-label="关闭" disabled={saving}
            onClick={closeEditor}><Icon name="close" /></button>
        </header>
        <div className="dialog-body">
          <form id={formId} className="permissions-form" onSubmit={savePermissions}>
            <fieldset disabled={saving}>
              <legend className="sr-only">群聊权限</legend>
              {permissions.map(({ key, label, help }) => {
                const labelId = `permission-label-${idPrefix}-${key}`
                const helpId = `permission-help-${idPrefix}-${key}`
                return <label className="permission-option" key={key}>
                  <span className="permission-copy"><strong id={labelId}>{label}</strong>
                    <span id={helpId}>{help}</span></span>
                  <input type="checkbox" name={key} checked={draft[key]}
                    aria-labelledby={labelId} aria-describedby={helpId}
                    aria-invalid={key === 'allowReply' && replyValidationShown ? 'true' : undefined}
                    ref={key === 'allowReply' ? replyInput : undefined}
                    onChange={event => updatePermission(key, event.currentTarget.checked)} />
                </label>
              })}
            </fieldset>
            <p className="banner" data-tone="info">允许查询需要同时允许回复。群内查询只返回发起人有权查看、且已为本群审批的摘要。</p>
            {dialogError && <p id="dialog-feedback" className="banner" data-tone="danger" role="alert">{dialogError}</p>}
          </form>
        </div>
        <footer className="dialog-footer">
          <button type="button" className="button secondary permissions-cancel" disabled={saving} onClick={closeEditor}>取消</button>
          <button type="submit" id="save-permissions" className="button primary" form={formId}
            disabled={saving || unchanged || !canEditGroups}>
            {saving ? '正在保存…' : '保存权限'}
          </button>
        </footer>
      </>}
    </dialog>
  </div>
}
