import React, { useEffect, useRef, useState } from 'react'
import { createRequestKey, listAll, requestJson, workspacePath } from './api.js'
import { Icon } from './workbench.jsx'

const profiles = [
  { channel: 'wecom', label: '企业微信智能机器人', summary: '支持获准的企业微信单聊和主动 @ 的群消息。', trial: 'wecom-dm' },
  { channel: 'wechat', label: '个人微信 ClawBot', summary: '支持获准的个人微信私聊。', trial: 'wechat-dm' },
]
const statuses = {
  binding_pending: ['待绑定', 'amber'],
  enabled: ['可用', 'green'],
  disabled: ['已停用', 'gray'],
  expired: ['授权过期', 'red'],
  revoking: ['撤销中', 'amber'],
  revoked: ['已撤销', 'gray'],
}
const actions = { disable: '停用连接', revoke: '撤销授权' }
const sections = [['connections', '连接'], ['disclosures', '群摘要审批'], ['incidents', '接入记录']]

function connectionStatus(connection) {
  if (!connection) return ['未绑定', 'gray']
  if (connection.status === 'enabled'
    && ['intake', 'query'].some(ability => connection.capabilities?.[ability] !== 'available')) {
    return ['部分可用', 'amber']
  }
  return statuses[connection.status] ?? ['待核验', 'gray']
}

function ConnectionStatus({ connection }) {
  const [label, tone] = connectionStatus(connection)
  return <span className="chip" data-tone={tone}>{label}</span>
}

function ConnectionCapabilities({ connection }) {
  return <div className="channel-session-flags">{[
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

function useConnectionRecords(workspaceId, describeError) {
  const path = workspacePath(workspaceId, '/connections')
  const [list, setList] = useState({ loading: true, items: [], error: '' })
  const [reload, setReload] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    setList(previous => ({ ...previous, loading: true, error: '' }))
    listAll(path, { signal: controller.signal }).then(items => {
      if (!controller.signal.aborted) setList({ items, loading: false, error: '' })
    }).catch(error => {
      if (!controller.signal.aborted) setList(previous => ({ ...previous, loading: false, error: describeError(error) }))
    })
    return () => controller.abort()
  }, [path, reload, describeError])

  return { list, path, refresh: () => setReload(value => value + 1) }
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
      const connections = list.items.filter(connection => connection.channel === profile.channel && connection.status !== 'revoked')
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

export function ChannelsPage({ workspace, csrfToken, describeError, onOpenDemo, onGoInbox }) {
  const { list, path, refresh } = useConnectionRecords(workspace.id, describeError)
  const manage = workspace.permissions?.includes('connections:manage')
  const [section, setSection] = useState('connections')
  const [pending, setPending] = useState(null)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState(null)
  const dialog = useRef(null)
  const busyRef = useRef(false)
  const requestKeys = useRef(new Map())

  useEffect(() => {
    const element = dialog.current
    if (pending && !element.open) element.showModal()
    if (!pending && element.open) element.close()
  }, [pending])

  async function change(command) {
    if (!manage || busyRef.current || !command) return
    busyRef.current = true
    setBusy(true)
    setFeedback(null)
    try {
      if (command.profile) {
        const { channel, label } = command.profile
        const key = requestKeys.current.get(channel) || createRequestKey()
        requestKeys.current.set(channel, key)
        await requestJson(path, { method: 'POST', body: { channel, label }, csrfToken, idempotencyKey: key })
        requestKeys.current.delete(channel)
        setFeedback({ tone: 'success', message: '已登记连接。请在 Gateway 核验授权。' })
      } else {
        const { connection, action } = command
        const { data } = await requestJson(`${path}/${encodeURIComponent(connection.id)}`, {
          method: 'PATCH', body: { action, expectedVersion: connection.version }, csrfToken,
        })
        setFeedback({ tone: 'success', message: data.status === 'revoking' ? '撤销已受理，等待网关确认。' : '已更新连接状态。' })
      }
      setPending(null)
    } catch (error) {
      setFeedback({ tone: 'danger', message: describeError(error) })
      setPending(null)
    } finally {
      refresh()
      busyRef.current = false
      setBusy(false)
    }
  }

  return <div className="channels-page">
    <header className="page-heading">
      <div><h1>渠道连接</h1><p>查看授权状态，并按会话验证收件和查询能力。</p></div>
      <button type="button" className="button primary" onClick={() => onOpenDemo('simulator')}>打开会话试用</button>
    </header>
    <p className="banner channel-offline-note" data-tone="info">试用会话使用离线演示数据</p>
    {!manage && <p className="banner" data-tone="warning">当前身份可查看连接状态。连接管理需要工作区授权。</p>}
    {feedback && <p className="banner" role="status" data-tone={feedback.tone}>{feedback.message}</p>}
    <nav className="channel-section-nav" aria-label="连接管理视图">
      {sections.map(([key, label]) => <button key={key} type="button" className="channel-section-button"
        aria-pressed={key === section} onClick={() => setSection(key)}>{label}</button>)}
    </nav>
    <div className="channel-section-content">
      {section === 'connections' ? <>
        {list.error && <div className="banner" data-tone="danger" role="alert">
          <p>无法读取连接。{list.error}</p>
          <button type="button" className="button secondary compact" onClick={refresh}>重新读取</button>
        </div>}
        <div className="channel-grid" aria-busy={list.loading}>
          {profiles.map(profile => {
            const connections = list.items.filter(connection => connection.channel === profile.channel)
            const current = connections.find(connection => connection.status !== 'revoked')
            return <article className="panel channel-card" key={profile.channel} data-channel={profile.channel}>
              <div className="channel-card-heading">
                <div className="channel-card-title">
                  <span className="channel-card-icon" aria-hidden="true"><Icon name="chat" /></span>
                  <div><h2>{profile.label}</h2><p className="muted">{profile.summary}</p></div>
                  {list.loading && !current ? <span className="chip">读取中</span> : <ConnectionStatus connection={current} />}
                </div>
              </div>
              <div className="channel-sessions">
                <header className="section-head channel-section-head"><h3>本机连接</h3></header>
                {connections.length ? <div className="channel-session-list">{connections.map(connection => <div className="channel-session-row" key={connection.id}>
                  <div className="channel-session-name"><div className="channel-session-copy"><strong>{connection.label}</strong>
                    <ConnectionStatus connection={connection} /></div><ConnectionCapabilities connection={connection} /></div>
                  {manage && !['revoking', 'revoked'].includes(connection.status) && <details className="live-connection-actions">
                    <summary className="button quiet compact">管理</summary>
                    <div className="account-actions panel">
                      {['enabled', 'binding_pending'].includes(connection.status) && <button type="button" className="button secondary compact"
                        disabled={busy} onClick={() => void change({ connection, action: 'disable' })}>{actions.disable}</button>}
                      {connection.status === 'disabled' && <p className="small muted">通过 Gateway 能力验证后可启用。</p>}
                      <button type="button" className="button danger compact" disabled={busy}
                        onClick={() => setPending({ connection, action: 'revoke' })}>{actions.revoke}</button>
                    </div>
                  </details>}
                </div>)}</div> : <p className="channel-status-note">{list.loading ? '正在读取连接…' : '登记后由本机 Gateway 核验授权。'}</p>}
              </div>
              <div className="inline live-channel-actions">
                {manage && !current && <button type="button" className="button primary" disabled={list.loading || Boolean(list.error) || busy}
                  onClick={() => setPending({ profile })}>登记连接</button>}
                <button type="button" className="button secondary" onClick={() => onOpenDemo('simulator', profile.trial)}>试用会话</button>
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
      </> : <section className="panel stack">
        <h2>{section === 'disclosures' ? '群摘要审批' : '接入记录'}</h2>
        <p className="small muted">{section === 'disclosures' ? '可在离线演示中检查按群与内容版本审批的流程。' : '可在离线演示中核对重复投递、消息冲突和接入异常。'}</p>
        <div><button type="button" className="button primary" onClick={() => onOpenDemo('channels', section)}>打开离线演示</button></div>
      </section>}
    </div>
    <dialog className="dialog" ref={dialog} aria-labelledby="connection-dialog-title"
      onClick={event => { if (event.target === event.currentTarget && !busyRef.current) setPending(null) }}
      onCancel={event => { event.preventDefault(); if (!busyRef.current) setPending(null) }}>
      {pending && <>
        <header className="dialog-head">
          <h2 id="connection-dialog-title">{pending.profile ? '登记渠道连接' : '撤销渠道授权？'}</h2>
          <button type="button" className="button icon-only dialog-close" aria-label="关闭" disabled={busy}
            onClick={() => setPending(null)}><Icon name="close" /></button>
        </header>
        <div className="dialog-body">
          <p>{pending.profile
            ? `为「${pending.profile.label}」生成待绑定连接。后续由 Gateway 核验授权。`
            : `撤销「${pending.connection.label}」之后，该连接停止收件与会话查询。`}</p>
        </div>
        <footer className="dialog-footer">
          <button type="button" className="button quiet" disabled={busy} onClick={() => setPending(null)}>取消</button>
          <button type="button" className={`button ${pending.profile ? 'primary' : 'danger'}`} disabled={busy}
            onClick={() => void change(pending)}>{pending.profile ? '确认登记' : '确认撤销'}</button>
        </footer>
      </>}
    </dialog>
  </div>
}
