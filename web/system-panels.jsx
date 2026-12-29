import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRequestKey, errorHasKnownNoWrite, listAll, requestBackupImport, requestJson, workspacePath } from './api.js'
import { useNativeDialog } from './dialogs.jsx'

const usableCapability = value => value === 'available' || value === 'conditional'

function explain(error, describeError) {
  try {
    const message = describeError?.(error)
    if (typeof message === 'string' && message.trim()) return message
  } catch {
    // Preserve a useful request error if the host formatter fails.
  }
  return error instanceof Error && error.message ? error.message : '请求暂时无法完成，请检查登录状态后重试。'
}

function dateLabel(value) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.valueOf()) ? String(value) : new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}

function byteLabel(value) {
  if (!Number.isFinite(Number(value))) return '—'
  const bytes = Number(value)
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
}

function CountList({ counts }) {
  if (!counts || typeof counts !== 'object') return null
  const labels = [
    ['users', '用户'],
    ['workspaces', '工作区'],
    ['memberships', '成员关系'],
    ['connections', '连接'],
    ['conversations', '会话'],
    ['rawMessages', '原文'],
    ['messages', '消息'],
    ['items', '事项'],
  ]
  const values = labels.filter(([key]) => counts[key] !== undefined && counts[key] !== null && Number.isFinite(Number(counts[key])))
  if (!values.length) return null
  return <dl className="system-count-list">{values.map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{Number(counts[key]).toLocaleString('zh-CN')}</dd></div>)}</dl>
}

function checkLabel(value) {
  if (value === true || value === 'ok') return '通过'
  if (value === false) return '未通过'
  if (Array.isArray(value)) return value.length ? value.length + ' 项异常' : '通过'
  if (value && typeof value === 'object') {
    if (value.ok === true || value.valid === true) return '通过'
    if (value.ok === false || value.valid === false) return '未通过'
    if (Array.isArray(value.violations)) return value.violations.length ? value.violations.length + ' 项异常' : '通过'
  }
  return typeof value === 'string' && value ? value : '待确认'
}

function SnapshotChecks({ snapshot }) {
  if (!snapshot || (!snapshot.integrity && snapshot.foreignKeys === undefined)) return null
  return (
    <dl className="system-check-list">
      {snapshot.integrity !== undefined && <div><dt>摘要与完整性</dt><dd>{checkLabel(snapshot.integrity)}</dd></div>}
      {snapshot.foreignKeys !== undefined && <div><dt>外键约束</dt><dd>{checkLabel(snapshot.foreignKeys)}</dd></div>}
    </dl>
  )
}

function connectionCanQuery(connection) {
  return connection?.status === 'enabled'
    && usableCapability(connection?.capabilities?.query)
    && usableCapability(connection?.capabilities?.reply)
}

function sessionCanQuery(connection, session) {
  return connectionCanQuery(connection) && session?.allowQuery === true && session?.allowReply === true
}

function connectionName(connection) {
  return connection?.label || connection?.channel || '未命名连接'
}

function sessionName(session) {
  return session?.label || session?.type || session?.id || '未命名会话'
}

export function ConversationQueryPage({ workspace, describeError }) {
  const [data, setData] = useState({ workspaceId: '', loading: false, error: null, connections: [] })
  const [refreshKey, setRefreshKey] = useState(0)
  const requestVersion = useRef(0)
  const workspaceId = workspace?.id || ''

  useEffect(() => {
    const version = ++requestVersion.current
    const controller = new AbortController()
    if (!workspaceId) {
      setData({ workspaceId: '', loading: false, error: null, connections: [] })
      return () => controller.abort()
    }
    setData({ workspaceId, loading: true, error: null, connections: [] })
    async function readConnections() {
      try {
        const connections = await listAll(workspacePath(workspaceId, '/connections'), { signal: controller.signal })
        const details = await Promise.all(connections.map(async connection => {
          try {
            const conversations = await listAll(
              workspacePath(workspaceId, '/connections/' + encodeURIComponent(connection.id) + '/conversations'),
              { signal: controller.signal },
            )
            return { connection, conversations, error: null }
          } catch (error) {
            if (controller.signal.aborted) throw error
            return { connection, conversations: [], error }
          }
        }))
        if (requestVersion.current === version && !controller.signal.aborted) {
          setData({ workspaceId, loading: false, error: null, connections: details })
        }
      } catch (error) {
        if (controller.signal.aborted) return
        if (requestVersion.current === version) setData({ workspaceId, loading: false, error, connections: [] })
      }
    }
    readConnections()
    return () => controller.abort()
  }, [workspaceId, refreshKey])

  const current = data.workspaceId === workspaceId
  const loading = Boolean(workspaceId) && (!current || data.loading)
  const connections = current ? data.connections : []
  const sessions = connections.flatMap(({ connection, conversations }) => conversations
    .filter(session => sessionCanQuery(connection, session))
    .map(session => ({ connection, session })))
  const partialErrors = connections.filter(row => row.error)

  return (
    <section className="interface-panel" aria-labelledby="conversation-query-title">
      <header className="page-heading interface-section-heading">
        <div>
          <h2 className="interface-section-title" id="conversation-query-title">会话查询</h2>
          <p className="muted">查看当前工作区的可查询会话，在相应会话中发送查询命令。</p>
        </div>
      </header>

      <section className="study-section stack" aria-labelledby="query-sessions-title">
        <div className="section-heading">
          <div>
            <h3 id="query-sessions-title">可查询会话</h3>
          </div>
          <button className="button secondary compact" type="button" onClick={() => setRefreshKey(value => value + 1)} disabled={!workspaceId || loading}>重新读取</button>
        </div>
        {!workspaceId && <div className="banner" data-tone="info">请先选择工作区。</div>}
        {loading && <p className="muted" role="status">正在读取连接与会话授权…</p>}
        {current && data.error && <div className="banner" data-tone="danger" role="alert">{explain(data.error, describeError)}</div>}
        {current && partialErrors.map(({ connection, error }) => (
          <div className="banner" data-tone="warning" role="alert" key={connection.id}>
            <strong>{connectionName(connection)}</strong><p>{explain(error, describeError)}</p>
          </div>
        ))}
        {current && !loading && !data.error && sessions.length === 0 && partialErrors.length === 0 && (
          <div className="empty-state"><strong>当前没有可查询的会话</strong><p>连接授权、会话查询权限和会话回复权限均可用时，会显示在这里。</p></div>
        )}
        {sessions.map(({ connection, session }) => (
          <article className="study-setting-row query-session-row" key={connection.id + ':' + session.id}>
            <div className="study-setting-copy">
              <strong>{sessionName(session)}</strong>
              <p>{connectionName(connection)} · {connection.channel || '连接渠道'}</p>
            </div>
            <div className="query-session-status"><span className="chip" data-tone="blue">允许查询</span></div>
          </article>
        ))}
      </section>

      <section className="study-section stack" aria-labelledby="query-commands-title">
        <div><h3 id="query-commands-title">查询命令</h3></div>
        <ul className="query-command-list">
          <li><code>今天待办</code><span>查询今天的待办事项</span></li>
          <li><code>后续日程</code><span>查询后续日程安排</span></li>
        </ul>
      </section>
    </section>
  )
}

function validBackupName(value) {
  return Boolean(value) && [...value].length <= 80 && value.isWellFormed() && !/\p{Cc}/u.test(value)
}

export function SystemSettingsPage({ system, systemError, csrfToken, reloadSystem, describeError }) {
  const [nameForm, setNameForm] = useState(null)
  const [recovery, setRecovery] = useState(null)
  const [busy, setBusy] = useState('')
  const [formError, setFormError] = useState('')
  const [feedback, setFeedback] = useState(null)
  const [rename, setRename] = useState(null)
  const dialogTrigger = useRef(null)
  const renameInput = useRef(null)
  const renameTrigger = useRef(null)
  const restoreNameFocus = useRef(false)
  const lastNameTap = useRef(null)
  const busyRef = useRef(false)
  const attempts = useRef({})
  const uploadInput = useRef(null)
  const snapshots = Array.isArray(system?.snapshots) ? system.snapshots : []
  const canMaintain = system?.canMaintainSystem === true
  const name = nameForm?.value.trim() ?? ''
  const nameValid = validBackupName(name)
  const renameId = rename?.snapshotId
  const title = nameForm ? '创建本机备份'
    : recovery?.error ? '隔离恢复失败' : '正在生成隔离副本'
  const { dialogRef, cancel, clickBackdrop } = useNativeDialog(Boolean(nameForm || recovery), closeDialog, title)

  useLayoutEffect(() => {
    if (renameId) {
      renameInput.current?.focus({ preventScroll: true })
      renameInput.current?.select()
    } else if (restoreNameFocus.current) {
      restoreNameFocus.current = false
      renameTrigger.current?.focus({ preventScroll: true })
    }
  }, [renameId])

  function closeDialog() {
    if (busyRef.current) return
    setNameForm(null)
    setRecovery(null)
    setFormError('')
  }

  function begin(label) {
    if (!canMaintain || busyRef.current) return false
    busyRef.current = true
    setBusy(label)
    setFeedback(null)
    return true
  }

  function finish() {
    busyRef.current = false
    setBusy('')
  }

  function requestKey(kind, signature) {
    if (attempts.current[kind]?.signature !== signature) {
      attempts.current[kind] = { signature, key: createRequestKey() }
    }
    return attempts.current[kind].key
  }

  function resetKeyAfterKnownFailure(kind, error) {
    if (error.code !== 'SYSTEM_OPERATION_BUSY' && errorHasKnownNoWrite(error)) delete attempts.current[kind]
  }

  function openBackupForm(trigger) {
    dialogTrigger.current = trigger
    setFormError('')
    setNameForm({ value: '本机备份 ' + dateLabel(new Date()) })
  }

  async function saveName(event) {
    event.preventDefault()
    if (!nameValid || !begin('创建备份')) return
    setFormError('')
    try {
      const { data } = await requestJson('/api/v1/system/backups', {
        method: 'POST', body: { name }, csrfToken, idempotencyKey: requestKey('backup', name),
      })
      delete attempts.current.backup
      setFeedback({ tone: 'success', message: '已创建备份「' + data.snapshot.name + '」。' })
      setNameForm(null)
      reloadSystem()
    } catch (error) {
      resetKeyAfterKnownFailure('backup', error)
      setFormError(explain(error, describeError))
    } finally {
      finish()
    }
  }

  function startRename(snapshot, trigger) {
    if (!canMaintain || busyRef.current || rename) return
    renameTrigger.current = trigger
    setRename({ snapshotId: snapshot.id, originalName: snapshot.name, value: snapshot.name, error: '' })
  }

  function handleNameTap(event, snapshot) {
    if (event.pointerType !== 'touch') return
    const current = { id: snapshot.id, time: event.timeStamp, x: event.clientX, y: event.clientY }
    const previous = lastNameTap.current
    if (previous?.id === current.id && current.time - previous.time <= 400
        && Math.hypot(current.x - previous.x, current.y - previous.y) < 24) {
      lastNameTap.current = null
      startRename(snapshot, event.currentTarget)
    } else {
      lastNameTap.current = current
    }
  }

  function closeRename(returnFocus) {
    restoreNameFocus.current = returnFocus
    setRename(null)
  }

  async function saveRename(returnFocus) {
    if (!rename || busyRef.current) return
    const value = rename.value.trim()
    if (value === rename.originalName) {
      closeRename(returnFocus)
      return
    }
    if (!validBackupName(value)) {
      setRename(current => ({ ...current, error: '请输入 1 至 80 个字符。' }))
      return
    }
    if (!begin('改名')) return
    setRename(current => ({ ...current, error: '' }))
    try {
      await requestJson('/api/v1/system/backups/' + encodeURIComponent(rename.snapshotId), {
        method: 'PATCH', body: { name: value }, csrfToken,
      })
      closeRename(returnFocus)
      reloadSystem()
    } catch (error) {
      setRename(current => ({ ...current, error: explain(error, describeError) }))
    } finally {
      finish()
    }
  }

  async function restoreSnapshot(snapshot, trigger) {
    if (!begin('隔离恢复')) return
    if (trigger) dialogTrigger.current = trigger
    setRecovery({ snapshot })
    try {
      const { data } = await requestJson('/api/v1/system/restores', {
        method: 'POST',
        body: { snapshotId: snapshot.id },
        csrfToken,
        idempotencyKey: requestKey('restore', snapshot.id),
      })
      delete attempts.current.restore
      setRecovery(null)
      window.location.hash = 'recovery/' + encodeURIComponent(data.recoveryId)
    } catch (error) {
      resetKeyAfterKnownFailure('restore', error)
      setRecovery({ snapshot, error: explain(error, describeError) })
    } finally {
      finish()
    }
  }

  async function importFile(event) {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file || !begin('导入副本')) return
    try {
      const { data } = await requestBackupImport('/api/v1/system/backups/import', file, { csrfToken })
      setFeedback({ tone: 'success', message: (data.alreadyPresent ? '备份列表已有「' : '已导入副本「') + data.snapshot.name + '」。' })
      reloadSystem()
    } catch (error) {
      setFeedback({ tone: 'danger', message: explain(error, describeError) })
    } finally {
      finish()
    }
  }

  return (
    <section className="interface-panel system-settings" aria-label="系统设置">
      {systemError && <div className="banner system-read-error" data-tone="danger" role="alert">
        <span>{typeof systemError === 'string' ? systemError : explain(systemError, describeError)}</span>
        <button className="button secondary compact" type="button" onClick={reloadSystem} disabled={Boolean(busy)}>重新读取</button>
      </div>}
      {feedback && <div className="banner" data-tone={feedback.tone} role={feedback.tone === 'danger' ? 'alert' : 'status'}>{feedback.message}</div>}
      {!system && !systemError && <p className="muted" role="status">正在读取系统信息…</p>}

      {system && <>
        <section className="study-section stack system-backups" aria-labelledby="system-backups-title">
          <div className="section-heading system-backup-heading">
            <div>
              <h2 id="system-backups-title">本机备份</h2>
              <p className="small muted">备份覆盖本机全部工作区，保留 14 天。</p>
            </div>
            {canMaintain && <div className="study-actions">
              <input ref={uploadInput} type="file" accept=".mwbackup,application/vnd.message-workbench.backup"
                aria-label="选择副本文件" onChange={importFile} hidden />
              <button className="button secondary" type="button" onClick={() => uploadInput.current?.click()}
                disabled={Boolean(busy)}>{busy === '导入副本' ? '正在导入…' : '导入副本'}</button>
              <button className="button primary" type="button" onClick={event => openBackupForm(event.currentTarget)}
                disabled={Boolean(busy)}>创建本机备份</button>
            </div>}
          </div>
          {!canMaintain && <p className="small muted">本机备份由系统维护者管理。</p>}
          {canMaintain && snapshots.length === 0 && <div className="empty-state"><strong>暂无本机备份</strong><p>创建备份或导入 .mwbackup 副本文件。</p></div>}
          {canMaintain && snapshots.length > 0 && <>
            <p className="small muted system-rename-hint" id="system-rename-hint">
              双击名称改名。<span className="sr-only">也可聚焦名称后按回车键。编辑时回车保存，按 Escape 取消。</span>
            </p>
            <div className="system-snapshot-list">
              {snapshots.map(snapshot => {
                const editing = renameId === snapshot.id
                const nameId = 'backup-name-' + snapshot.id
                const errorId = 'backup-name-error-' + snapshot.id
                return (
                  <article className="system-snapshot-row" key={snapshot.id} aria-labelledby={nameId}>
                    <div className="system-snapshot-copy">
                      <h3 id={nameId} className="system-snapshot-heading">
                        <button type="button" className="system-snapshot-name" hidden={editing} disabled={Boolean(busy)}
                          aria-describedby="system-rename-hint" title="双击名称改名"
                          onDoubleClick={event => startRename(snapshot, event.currentTarget)}
                          onPointerUp={event => handleNameTap(event, snapshot)}
                          onClick={event => {
                            if (event.detail === 0) startRename(snapshot, event.currentTarget)
                          }}>{snapshot.name}</button>
                        {editing && <span className="sr-only">{snapshot.name}</span>}
                      </h3>
                      {editing && <form className="system-inline-rename" onSubmit={event => {
                        event.preventDefault()
                        saveRename(true)
                      }}>
                        <input ref={renameInput} className="input" type="text" value={rename.value} maxLength={160}
                          aria-label="备份名称" aria-invalid={Boolean(rename.error)}
                          aria-describedby={rename.error ? errorId : 'system-rename-hint'}
                          enterKeyHint="done" readOnly={Boolean(busy)}
                          onChange={event => setRename({ ...rename, value: event.target.value, error: '' })}
                          onBlur={() => { if (!rename.error) saveRename(false) }}
                          onKeyDown={event => {
                            if (event.key === 'Escape' && !busyRef.current) {
                              event.preventDefault()
                              event.stopPropagation()
                              closeRename(true)
                            }
                          }} />
                        {rename.error && <p id={errorId} className="system-rename-error" role="alert">{rename.error}</p>}
                      </form>}
                      <details className="system-snapshot-disclosure">
                        <summary className="system-snapshot-meta">
                          <i className="ico ico-right" aria-hidden="true" />
                          <time dateTime={snapshot.createdAt}>{dateLabel(snapshot.createdAt)}</time>
                          <span>{byteLabel(snapshot.bytes)}</span>
                          {snapshot.integrity === 'ok' && snapshot.foreignKeys === 'ok'
                            && <span className="system-check-state">校验通过</span>}
                          <span className="sr-only">备份详情</span>
                        </summary>
                        <div className="system-snapshot-details">
                          <CountList counts={snapshot.counts} /><SnapshotChecks snapshot={snapshot} />
                        </div>
                      </details>
                    </div>
                    <div className="system-snapshot-actions">
                      <button className="button secondary compact system-restore-action" type="button" disabled={Boolean(busy)}
                        aria-describedby={nameId} onClick={event => restoreSnapshot(snapshot, event.currentTarget)}>隔离恢复</button>
                      <a className="button quiet compact system-download-action"
                        href={'/api/v1/system/backups/' + encodeURIComponent(snapshot.id) + '/download'} download
                        aria-describedby={nameId}>下载副本</a>
                    </div>
                  </article>
                )
              })}
            </div>
          </>}
        </section>
        <details className="system-runtime">
          <summary><i className="ico ico-right" aria-hidden="true" />本机运行信息</summary>
          <div className="system-runtime-body">
            <dl className="system-detail-list">
              <div><dt>应用版本</dt><dd>{system.appVersion || '—'}</dd></div>
              <div><dt>数据库结构版本</dt><dd>{system.schemaVersion ?? '—'}</dd></div>
              {system.directory && <div><dt>数据目录</dt><dd className="system-path">{system.directory}</dd></div>}
            </dl>
            <button className="button quiet compact" type="button" onClick={reloadSystem} disabled={Boolean(busy)}>重新读取</button>
          </div>
        </details>
      </>}

      <dialog ref={dialogRef} className={'dialog system-action-dialog ' + (nameForm ? 'system-name-dialog' : 'system-restore-result-dialog')}
        aria-labelledby="system-action-title" onCancel={cancel} onClick={clickBackdrop}
        onClose={() => dialogTrigger.current?.focus({ preventScroll: true })}>
        <header className="dialog-head">
          <h2 id="system-action-title" tabIndex={nameForm ? undefined : -1} data-autofocus={nameForm ? undefined : true}>{title}</h2>
        </header>
        <div className="dialog-body stack">
          {formError && <p className="banner" data-tone="danger" role="alert">{formError}</p>}
          {nameForm && <form id="system-backup-name" className="system-name-form" onSubmit={saveName}>
            <label className="field" htmlFor="system-backup-display-name">备份名称
              <input id="system-backup-display-name" className="input" type="text" value={nameForm.value} maxLength={160}
                onChange={event => setNameForm({ ...nameForm, value: event.target.value })} required data-autofocus />
            </label>
            {name && !nameValid && <small>请输入 1 至 80 个字符。</small>}
          </form>}
          {recovery && !recovery.error && <p role="status">正在从「{recovery.snapshot.name}」生成隔离副本…</p>}
          {recovery?.error && <p className="banner" data-tone="danger" role="alert">{recovery.error}</p>}
        </div>
        {nameForm && <footer className="dialog-footer system-name-footer">
          <button className="button secondary" type="button" onClick={closeDialog} disabled={Boolean(busy)}>取消</button>
          <button className="button primary" type="submit" form="system-backup-name" disabled={!nameValid || Boolean(busy)}>
            {busy ? '正在创建…' : '创建备份'}
          </button>
        </footer>}
        {recovery?.error && <footer className="dialog-footer">
          <button className="button secondary" type="button" onClick={closeDialog}>关闭</button>
          <button className="button primary" type="button" onClick={() => restoreSnapshot(recovery.snapshot)}>重试隔离恢复</button>
        </footer>}
      </dialog>
    </section>
  )
}
