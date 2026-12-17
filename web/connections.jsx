import React, { useEffect, useRef, useState } from 'react'
import { createRequestKey, listAll, requestJson, workspacePath } from './api.js'
import { Icon } from './workbench.jsx'
import { ConnectionGroupsPage } from './connection-groups.jsx'

const profiles = [
  { channel: 'wecom', label: '企业微信智能机器人', summary: '支持企业微信单聊，以及获准群内由成员主动 @ 的文本提交和会话查询。', trial: 'wecom-dm' },
  { channel: 'wechat', label: '个人微信 ClawBot', summary: '仅支持个人私聊中的主动提交与同一授权私聊查询。', trial: 'wechat-dm' },
]
const statuses = {
  binding_pending: ['待绑定', 'amber'],
  enabled: ['可用', 'green'],
  disabled: ['已停用', 'gray'],
  expired: ['授权过期', 'red'],
  revoking: ['撤销中', 'amber'],
  revoked: ['授权已撤销', 'gray'],
}
const actions = { enable: '启用连接', disable: '停用连接', revoke: '撤回鉴权' }
const sections = [['connections', '连接'], ['disclosures', '群摘要审批'], ['incidents', '接入记录']]

function currentConnections(items, channel) {
  return items.filter(connection => connection.channel === channel && connection.status !== 'revoked')
}

function formatConnectionTime(value, timeZone) {
  const timestamp = Date.parse(value || '')
  if (!Number.isFinite(timestamp)) return '时间未知'
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).format(timestamp)
}

function closeManagementMenu(trigger) {
  const menu = trigger.closest('.live-connection-actions, .channel-current-menu')
  if (!menu) return trigger
  menu.open = false
  return menu.querySelector('summary') ?? trigger
}

function connectionStatus(connection) {
  if (!connection) return ['未绑定', 'gray']
  if (connection.status === 'enabled'
    && ['intake', 'query'].some(ability => connection.capabilities?.[ability] !== 'available')) {
    return ['部分能力', 'amber']
  }
  return statuses[connection.status] ?? ['待核验', 'gray']
}

function ConnectionStatus({ connection }) {
  const [label, tone] = connectionStatus(connection)
  return <span className="chip" data-tone={tone}>{label}</span>
}

function ConnectionCapabilities({ connection, showStatus = false }) {
  return <div className="channel-session-flags">{showStatus && <ConnectionStatus connection={connection} />}{[
    ['intake', '收件'],
    ['query', '查询'],
  ].map(([ability, label]) => {
    const enabled = connection.status === 'enabled'
    const status = connection.capabilities?.[ability]
    const [text, tone] = enabled && status === 'available' ? [`可${label}`, 'green']
      : enabled && status === 'conditional' ? [`${label}需核验`, 'amber'] : [`未开放${label}`, 'gray']
    return <span className="chip" key={ability} data-tone={tone}>{text}</span>
  })}</div>
}

function capabilityIsActive(connection, ability) {
  return ['available', 'conditional'].includes(connection.capabilities?.[ability])
}

function useConnectionConversations(workspaceId, connection, canManage, describeError) {
  const path = connection
    ? workspacePath(workspaceId, `/connections/${encodeURIComponent(connection.id)}/conversations`)
    : ''
  const requestKey = connection ? JSON.stringify([
    workspaceId,
    connection.id,
    connection.version,
    connection.authorizationVersion,
    connection.status,
    connection.capabilities,
  ]) : `${workspaceId}:none`
  const keyRef = useRef(requestKey)
  keyRef.current = requestKey
  const shouldLoad = canManage && Boolean(connection && path)
  const [reload, setReload] = useState(0)
  const [state, setState] = useState({ key: '', items: [], loading: false, error: '' })

  useEffect(() => {
    if (!shouldLoad) {
      setState({ key: requestKey, items: [], loading: false, error: '' })
      return undefined
    }

    const controller = new AbortController()
    let active = true
    setState(previous => ({
      key: requestKey,
      items: previous.key === requestKey ? previous.items : [],
      loading: true,
      error: '',
    }))

    async function read() {
      try {
        const items = await listAll(path, { signal: controller.signal })
        if (!active || controller.signal.aborted || keyRef.current !== requestKey) return
        setState({ key: requestKey, items, loading: false, error: '' })
      } catch (error) {
        if (active && !controller.signal.aborted && keyRef.current === requestKey) {
          setState({ key: requestKey, items: [], loading: false, error: describeError(error) })
        }
      }
    }

    void read()
    return () => {
      active = false
      controller.abort()
    }
  }, [path, requestKey, shouldLoad, describeError, reload])

  return {
    list: state.key === requestKey ? state : { key: requestKey, items: [], loading: Boolean(canManage && connection), error: '' },
    refresh: () => setReload(value => value + 1),
  }
}

function ConnectionSessions({ workspaceId, connection, canManage, describeError, connectionsLoading }) {
  const { list, refresh } = useConnectionConversations(workspaceId, connection, canManage, describeError)

  if (!canManage) return <p className="channel-no-sessions muted small">查看授权会话详情需要连接管理权限。</p>
  if (connectionsLoading && !connection) return <p className="channel-no-sessions muted small" role="status">正在读取授权会话…</p>
  if (!connection) return <p className="channel-no-sessions muted small">当前没有已授权会话。绑定后会在此显示会话范围和能力。</p>
  if (list.loading && !list.items.length) return <p className="channel-no-sessions muted small" role="status">正在读取授权会话…</p>
  if (list.error) return <div className="banner" data-tone="warning" role="alert">
    <p>无法读取授权会话。{list.error}</p>
    <button type="button" className="button secondary compact" onClick={refresh}>重新读取</button>
  </div>
  if (list.items.length === 0) return <p className="channel-no-sessions muted small">当前没有已授权会话。绑定后会在此显示会话范围和能力。</p>

  const unavailableNote = {
    binding_pending: '尚未绑定',
    disabled: '连接已停用',
    expired: '授权已过期',
    revoking: '撤回进行中',
    revoked: '授权已撤销',
  }[connection.status]

  return <div className="channel-session-list" aria-busy={list.loading}>
    {list.items.map(conversation => {
      const canReceive = connection.status === 'enabled'
        && conversation.allowIntake && capabilityIsActive(connection, 'intake')
      const canQuery = connection.status === 'enabled'
        && conversation.allowQuery && conversation.allowReply
        && capabilityIsActive(connection, 'query') && capabilityIsActive(connection, 'reply')
      const typeLabel = conversation.type === 'group' ? '群聊' : conversation.type === 'direct' ? '单聊' : '会话'
      return <div className="channel-session-row" key={conversation.id} data-conversation-id={conversation.id}>
        <div className="channel-session-name">
          <div className="channel-session-copy"><strong>{conversation.label || conversation.id}</strong>
            <span className="muted small">{typeLabel}{unavailableNote ? ` · ${unavailableNote}` : ''}</span></div>
          <div className="channel-session-flags">
            <span className="chip" data-tone={canReceive ? 'green' : 'gray'}>{canReceive ? '可收件' : '未开放收件'}</span>
            <span className="chip" data-tone={canQuery ? 'green' : 'gray'}>{canQuery ? '可查询' : '未开放查询'}</span>
          </div>
        </div>
      </div>
    })}
  </div>
}

function useConnectionRecords(workspaceId, describeError, pollForRevoking = false) {
  const path = workspacePath(workspaceId, '/connections')
  const [list, setList] = useState({ loading: true, items: [], error: '' })
  const [reload, setReload] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    let active = true
    let timer
    setList(previous => ({ ...previous, loading: true, error: '' }))

    async function read() {
      try {
        const items = await listAll(path, { signal: controller.signal })
        if (!active || controller.signal.aborted) return
        setList({ items, loading: false, error: '' })
        if (pollForRevoking && items.some(connection => connection.status === 'revoking')) {
          timer = window.setTimeout(() => void read(), 2_000)
        }
      } catch (error) {
        if (active && !controller.signal.aborted) {
          setList(previous => ({ ...previous, loading: false, error: describeError(error) }))
        }
      }
    }

    void read()
    return () => {
      active = false
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [path, reload, describeError, pollForRevoking])

  return {
    list,
    path,
    refresh: () => {
      setList(previous => ({ ...previous, loading: true, error: '' }))
      setReload(value => value + 1)
    },
  }
}

export function ConnectionOverview({ workspaceId, describeError }) {
  const { list, refresh } = useConnectionRecords(workspaceId, describeError)
  if (list.loading && !list.items.length) return <p className="small muted" role="status">正在读取连接…</p>
  if (list.error) return <div className="banner" data-tone="warning">
    <p>{list.error}</p>
    <button type="button" className="button secondary compact" onClick={refresh}>重新读取</button>
  </div>
  return <div className="setup-channel-summary" aria-busy={list.loading}>
    {profiles.map(profile => {
      const connections = currentConnections(list.items, profile.channel)
      const current = connections[0]
      return <article className="setup-channel-summary-row" key={profile.channel}>
        <div className="setup-channel-info"><strong>{profile.label}</strong><p>{profile.summary}</p></div>
        <div className="setup-channel-status">
          <ConnectionStatus connection={current} />
          {connections.length > 1 ? <span className="small muted">{connections.length} 条连接</span>
            : current && <ConnectionCapabilities connection={current} />}
        </div>
      </article>
    })}
  </div>
}

export function ChannelsPage({
  workspace,
  csrfToken,
  describeError,
  onOpenDemo,
  onGoInbox,
  groupConnectionId = '',
  onSelectGroupConnection = () => {},
}) {
  const { list, path, refresh } = useConnectionRecords(workspace.id, describeError, true)
  const manage = workspace.permissions?.includes('connections:manage')
  const [section, setSection] = useState('connections')
  const [pending, setPending] = useState(null)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState(null)
  const dialog = useRef(null)
  const recordsTab = useRef(null)
  const channelHeadings = useRef({})
  const busyRef = useRef(false)
  const focusOnClose = useRef(null)
  const previousGroupConnectionId = useRef(groupConnectionId)
  const previousStatuses = useRef(new Map())
  const requestKeys = useRef(new Map())

  useEffect(() => {
    const element = dialog.current
    if (!element) return
    if (pending && !element.open) {
      element.showModal()
      element.querySelector('.connection-dialog-cancel')?.focus()
    }
    if (!pending && element.open) {
      element.close()
      const focus = focusOnClose.current
      focusOnClose.current = null
      if (focus?.channel) channelHeadings.current[focus.channel]?.focus()
      else focus?.element?.focus()
    }
  }, [pending])

  useEffect(() => {
    const previousId = previousGroupConnectionId.current
    if (previousId && !groupConnectionId) {
      window.requestAnimationFrame(() => {
        const link = [...document.querySelectorAll('[data-group-connection-id]')]
          .find(element => element.dataset.groupConnectionId === previousId)
        link?.focus({ preventScroll: true })
      })
    }
    previousGroupConnectionId.current = groupConnectionId
  }, [groupConnectionId])

  useEffect(() => {
    if (!feedback) return undefined
    const currentFeedback = feedback
    const timer = window.setTimeout(() => {
      setFeedback(current => current === currentFeedback ? null : current)
    }, 4_200)
    return () => window.clearTimeout(timer)
  }, [feedback])

  useEffect(() => {
    const previous = previousStatuses.current
    const confirmed = list.items.find(connection => connection.status === 'revoked'
      && previous.get(connection.id) === 'revoking')
    previousStatuses.current = new Map(list.items.map(connection => [connection.id, connection.status]))
    if (confirmed) showFeedback('success', `${confirmed.label}的撤回鉴权已确认，记录已移入接入记录。`)
  }, [list.items])

  function dismissFeedback() {
    setFeedback(null)
  }

  function showFeedback(tone, message) {
    setFeedback({ tone, message })
  }

  function openPending(command, event) {
    if (!manage || busyRef.current || list.loading || list.error) return
    focusOnClose.current = { element: closeManagementMenu(event.currentTarget) }
    setPending(command)
  }

  async function change(command) {
    if (!manage || busyRef.current || list.loading || list.error || !command) return
    busyRef.current = true
    setBusy(true)
    dismissFeedback()
    try {
      if (command.profile) {
        const { channel, label } = command.profile
        const key = requestKeys.current.get(channel) || createRequestKey()
        requestKeys.current.set(channel, key)
        await requestJson(path, { method: 'POST', body: { channel, label }, csrfToken, idempotencyKey: key })
        requestKeys.current.delete(channel)
        showFeedback('success', '已登记连接。请在 Gateway 核验授权。')
      } else {
        const { connection, action } = command
        const { data } = await requestJson(`${path}/${encodeURIComponent(connection.id)}`, {
          method: 'PATCH', body: { action, expectedVersion: connection.version }, csrfToken,
        })
        const message = action === 'enable' ? `${data.label || connection.label}已启用。`
          : action === 'revoke' && data.status === 'revoking' ? '撤回鉴权已受理，等待 Gateway 确认。'
            : action === 'revoke' ? '鉴权已撤回。'
              : '已停用连接。'
        showFeedback('success', message)
      }
    } catch (error) {
      showFeedback('danger', describeError(error))
    } finally {
      const channel = command.profile?.channel || command.connection?.channel
      if (channel) focusOnClose.current = { channel }
      setPending(null)
      refresh()
      busyRef.current = false
      setBusy(false)
    }
  }

  function enableButton(connection, className) {
    return <button type="button" className={className}
      disabled={busy || list.loading || Boolean(list.error)}
      onClick={event => openPending({ connection, action: 'enable' }, event)}>{actions.enable}</button>
  }

  function renderConnection(connection, isCurrent = false) {
    const actionDisabled = busy || list.loading || Boolean(list.error)
    const canManageConnection = manage && !['revoking', 'revoked'].includes(connection.status)

    return <div className={`channel-session-row${isCurrent ? ' channel-current-row' : ''}`} key={connection.id}
      data-current={isCurrent ? 'true' : 'false'}>
      <div className={isCurrent ? 'channel-current-copy' : 'channel-session-name connection-row-copy'}>
        <strong>{connection.label}</strong>
        {isCurrent && <span className="small muted">当前连接</span>}
        <ConnectionCapabilities connection={connection} showStatus />
      </div>
      {!isCurrent && manage && connection.channel === 'wecom' && !['revoking', 'revoked'].includes(connection.status)
        && <button type="button" className="button secondary compact groups-link"
          data-group-connection-id={connection.id}
          onClick={() => onSelectGroupConnection(connection.id)}>查看已登记群聊</button>}
      {canManageConnection && <details className={`live-connection-actions${isCurrent ? ' channel-current-menu' : ''}`} name="connection-actions">
        <summary className="button quiet compact" aria-label={`管理 ${connection.label}`}>管理</summary>
        <div className={`account-actions panel${isCurrent ? ' channel-current-menu-body' : ''}`}>
          <div className={isCurrent ? 'channel-management-actions' : undefined}>
            {['enabled', 'binding_pending'].includes(connection.status) && <button type="button" className="button secondary compact"
              disabled={actionDisabled} onClick={event => {
                closeManagementMenu(event.currentTarget).focus({ preventScroll: true })
                void change({ connection, action: 'disable' })
              }}>{actions.disable}</button>}
            {connection.status === 'disabled' && enableButton(connection, 'button primary compact')}
            <button type="button" className="button danger compact" disabled={actionDisabled}
              onClick={event => openPending({ connection, action: 'revoke' }, event)}>{actions.revoke}</button>
          </div>
        </div>
      </details>}
      {connection.status === 'revoking' && <span className="small muted connection-revoking-note">等待 Gateway 确认撤回。</span>}
    </div>
  }

  const revokedConnections = list.items.filter(connection => connection.status === 'revoked')

  if (groupConnectionId) {
    const connection = list.items.find(item => item.id === groupConnectionId) ?? null
    return <ConnectionGroupsPage key={`${workspace.id}:${groupConnectionId}`}
      workspaceId={workspace.id} connectionId={groupConnectionId} connection={connection}
      connectionStatusView={<ConnectionStatus connection={connection} />}
      connectionLoading={list.loading && !connection} connectionError={list.error}
      canManage={manage} csrfToken={csrfToken} describeError={describeError}
      onBack={() => onSelectGroupConnection('')} onConnectionsChanged={refresh} />
  }

  function statusNote(connection, revokedCount) {
    if (!connection) return revokedCount > 0
      ? { status: 'revoked', text: '授权已撤销，需要重新授权后才能恢复服务。' }
      : { status: 'unbound', text: '尚未绑定，不会接收新消息或提供会话查询。' }
    if (connection.status === 'binding_pending') return { status: 'unbound', text: '尚未绑定，不会接收新消息或提供会话查询。' }
    if (connection.status === 'disabled') return { status: 'disabled', text: '连接已停用，重新启用后才会接收消息和查询。' }
    if (connection.status === 'expired') return { status: 'expired', text: '授权已过期，需要重新授权。' }
    if (connection.status === 'revoking') return { status: 'revoked', text: '撤回进行中。Gateway 确认后，连接将停止收件和会话查询。' }
    if (connection.status === 'enabled' && connectionStatus(connection)[0] === '部分能力') {
      const intakeActive = capabilityIsActive(connection, 'intake')
      const queryActive = capabilityIsActive(connection, 'query')
      const text = intakeActive && !queryActive ? '当前可收件，查询暂不可用。'
        : !intakeActive && queryActive ? '当前收件暂不可用，查询能力仍可用。'
          : '部分连接能力暂不可用，请核对 Gateway 授权状态。'
      return { status: 'partial', text }
    }
    return null
  }

  return <div className="channels-page">
    <header className="page-heading">
      <div><h1>渠道连接</h1><p>查看授权状态，并按会话验证收件和查询能力。</p></div>
      <button type="button" className="button primary" data-action="channel-open-simulator"
        onClick={() => onOpenDemo('simulator')}>打开会话试用</button>
    </header>
    <p className="banner channel-offline-note" data-tone="info">试用会话使用离线演示数据</p>
    {!manage && <p className="banner" data-tone="warning">当前身份可查看连接状态。连接管理需要工作区授权。</p>}
    {feedback && <div id="channel-feedback" className="toast channel-feedback" role="status" aria-live="polite" aria-atomic="true" data-tone={feedback.tone}>
      <span className="feedback-message">{feedback.message}</span>
      <button type="button" className="feedback-close" aria-label="关闭提示" onClick={dismissFeedback}><Icon name="close" /></button>
    </div>}
    <nav className="channel-section-nav" aria-label="连接管理视图">
      {sections.map(([key, label]) => <button key={key} type="button" className="channel-section-button"
        ref={key === 'incidents' ? recordsTab : undefined} data-section={key} aria-pressed={key === section} onClick={() => setSection(key)}>
        {label}{key === 'incidents' && revokedConnections.length > 0 && <span className="channel-section-count">{revokedConnections.length}</span>}
      </button>)}
    </nav>
    <div className="channel-section-content">
      {section === 'connections' ? <>
        {list.error && <div className="banner" data-tone="danger" role="alert">
          <p>无法读取连接。{list.error}</p>
          <button type="button" className="button secondary compact" onClick={refresh}>重新读取</button>
        </div>}
        <div className="channel-grid" aria-busy={list.loading}>
          {profiles.map(profile => {
            const connections = currentConnections(list.items, profile.channel)
            const current = connections[0]
            const otherConnections = connections.slice(1)
            const revokedCount = revokedConnections.filter(connection => connection.channel === profile.channel).length
            const currentStatusNote = statusNote(current, revokedCount)
            return <article className="panel channel-card" key={profile.channel} data-channel={profile.channel}>
              <div className="channel-card-heading">
                <div className="channel-card-title">
                  <span className="channel-card-icon" aria-hidden="true"><Icon name="chat" /></span>
                  <div><h2 tabIndex={-1} ref={element => { channelHeadings.current[profile.channel] = element }}>{profile.label}</h2>
                    <p className="muted">{profile.summary}</p></div>
                  {list.loading && !current ? <span className="chip">读取中</span>
                    : <ConnectionStatus connection={current || (revokedCount ? { status: 'revoked' } : null)} />}
                </div>
              </div>
              {!list.loading && !list.error && currentStatusNote
                && <p className="channel-status-note" data-status={currentStatusNote.status}>{currentStatusNote.text}</p>}
              <section className="channel-current-section" aria-label={`${profile.label}的当前连接`}>
                <h3>本机连接</h3>
                {current ? renderConnection(current, true)
                  : <div className="channel-current-empty"><strong>当前没有已登记连接</strong>
                    <span>{list.loading ? '正在读取连接…' : revokedCount > 0
                      ? '最近的授权已撤回。历史记录保留在接入记录。' : '登记后由本机 Gateway 核验授权。'}</span></div>}
                <button type="button" className="channel-history-link"
                  onClick={() => {
                    recordsTab.current?.focus({ preventScroll: true })
                    setSection('incidents')
                  }}>查看授权历史（{revokedCount} 条）</button>
                <details className="channel-active-connections">
                  <summary>其他未撤回连接（{otherConnections.length} 条）</summary>
                  {otherConnections.length > 0
                    ? <div className="channel-session-list">{otherConnections.map(connection => renderConnection(connection))}</div>
                    : <p>当前没有其他未撤回连接；已撤回授权保留在接入记录。</p>}
                </details>
              </section>
              <div className="channel-sessions">
                <header className="section-head channel-section-head">
                  <div><h3>授权会话</h3></div>
                  {manage && current?.channel === 'wecom' && <button type="button" className="button secondary compact groups-link"
                    data-group-connection-id={current.id}
                    onClick={() => onSelectGroupConnection(current.id)}>查看已登记群聊</button>}
                </header>
                <ConnectionSessions workspaceId={workspace.id} connection={current} canManage={manage}
                  describeError={describeError} connectionsLoading={list.loading} />
              </div>
              <div className="channel-actions">
                {manage && !current && <button type="button" className="button primary" disabled={list.loading || Boolean(list.error) || busy}
                  onClick={event => openPending({ profile }, event)}>登记连接</button>}
                {manage && current?.status === 'disabled' && enableButton(current, 'button primary')}
                <button type="button" className="button secondary" data-action="channel-try-connection"
                  onClick={() => onOpenDemo('simulator', profile.trial)}>试用会话</button>
              </div>
            </article>
          })}
        </div>
        <details className="panel channel-scope-disclosure">
          <summary>授权范围与网页入口</summary>
          <div className="channel-scope-content">
            <p className="small muted">会话范围由已核验的 Gateway 授权决定。网页粘贴消息使用当前工作区的权限。</p>
            <div><button type="button" className="button secondary" onClick={onGoInbox}>前往收件箱</button></div>
          </div>
        </details>
      </> : section === 'incidents' ? <section className="panel channel-incidents" aria-busy={list.loading}>
        <header className="section-head">
          <div><h2>接入记录</h2><p className="small muted">查看已撤回鉴权的连接及时间。</p></div>
          {revokedConnections.length > 0 && <span className="chip">{revokedConnections.length} 条撤回记录</span>}
        </header>
        {list.error && <div className="banner" data-tone="danger" role="alert">
          <p>无法读取连接记录。{list.error}</p>
          <button type="button" className="button secondary compact" onClick={refresh}>重新读取</button>
        </div>}
        {list.loading && <p className="small muted" role="status">正在读取接入记录…</p>}
        {!list.loading && !list.error && revokedConnections.length === 0 && <p className="empty">当前没有已撤回的连接记录。</p>}
        {revokedConnections.length > 0 && <div className="channel-incident-list">
          {revokedConnections.map(connection => {
            const profile = profiles.find(item => item.channel === connection.channel)
            return <article className="channel-incident-row channel-revocation-record" key={connection.id}>
              <div className="channel-incident-main">
                <div className="connection-record-title"><strong>{connection.label}</strong><span className="chip">已撤销</span></div>
                <p>{profile?.label || connection.channel} · 鉴权已撤回，记录保留。</p>
              </div>
              <time className="muted small" dateTime={connection.updatedAt || undefined}>
                {formatConnectionTime(connection.updatedAt, workspace.timeZone)}
              </time>
            </article>
          })}
        </div>}
        <div className="channel-incidents-offline">
          <p className="small muted">重复投递与消息冲突样例继续在离线演示中查看。</p>
          <button type="button" className="button primary" onClick={() => onOpenDemo('channels', 'incidents')}>打开离线演示</button>
        </div>
      </section> : <section className="panel stack">
        <h2>群摘要审批</h2>
        <p className="small muted">可在离线演示中检查按群与内容版本审批的流程。</p>
        <div><button type="button" className="button primary" onClick={() => onOpenDemo('channels', 'disclosures')}>打开离线演示</button></div>
      </section>}
    </div>
    <dialog className="dialog" ref={dialog} aria-labelledby="connection-dialog-title"
      onClick={event => { if (event.target === event.currentTarget && !busyRef.current) setPending(null) }}
      onCancel={event => { event.preventDefault(); if (!busyRef.current) setPending(null) }}>
      {pending && <>
        <header className="dialog-head">
          <div><h2 id="connection-dialog-title">{pending.profile ? '登记渠道连接'
            : pending.action === 'enable' ? '启用连接？' : '撤回鉴权？'}</h2>
            {busy && <p className="small muted" role="status">正在提交操作…</p>}
          </div>
          <button type="button" className="button icon-only dialog-close" aria-label="关闭" disabled={busy}
            onClick={() => setPending(null)}><Icon name="close" /></button>
        </header>
        <div className="dialog-body">
          <p>{pending.profile
            ? `为「${pending.profile.label}」生成待绑定连接。后续由 Gateway 核验授权。`
            : pending.action === 'enable'
              ? `启用「${pending.connection.label}」需要服务端确认以下三项条件。`
              : `撤回「${pending.connection.label}」的鉴权后，该连接停止收件与会话查询；撤回完成后，记录会保留在接入记录。`}</p>
          {pending.action === 'enable' && <div className="channel-enable-check-list" aria-label="启用前置条件">
            {[
              'Gateway 已报告在线及收件能力',
              '至少一个会话已授权收件',
              '至少一个发送者已映射到活跃成员',
            ].map(condition => <div className="channel-enable-check-row" data-ready="false" key={condition}>
              <span>{condition}</span><span className="chip" data-tone="amber">提交时核验</span>
            </div>)}
          </div>}
          {pending.action === 'enable' && <p className="small muted">点击确认后由本机 API 检查条件；任一条件未满足时连接保持停用。</p>}
        </div>
        <footer className="dialog-footer">
          <button type="button" className="button quiet connection-dialog-cancel" disabled={busy} onClick={() => setPending(null)}>取消</button>
          <button id="confirm-connection-action" type="button" className={`button ${pending.profile || pending.action === 'enable' ? 'primary' : 'danger'} connection-dialog-confirm`}
            disabled={busy || list.loading || Boolean(list.error)} onClick={() => void change(pending)}>
            {busy ? '正在提交…' : pending.profile ? '确认登记' : pending.action === 'enable' ? '确认启用' : '确认撤回鉴权'}
          </button>
        </footer>
      </>}
    </dialog>
  </div>
}
