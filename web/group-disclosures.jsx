import React, { useEffect, useRef, useState } from 'react'
import { itemPath, requestJson, workspacePath } from './api.js'

const connectionStatusLabels = {
  binding_pending: '待绑定',
  disabled: '已停用',
  expired: '授权过期',
  revoking: '撤销中',
  revoked: '授权已撤销',
}

async function readGroupDisclosures(workspaceId, signal) {
  const path = workspacePath(workspaceId, '/group-disclosures')
  const items = new Map()
  const seenCursors = new Set()
  const parameters = new URLSearchParams({ limit: '100' })
  let groups
  let cursor

  do {
    if (cursor) parameters.set('cursor', cursor)
    const { data } = await requestJson(`${path}?${parameters}`, { signal })
    if (!Array.isArray(data.groups) || !Array.isArray(data.items)) {
      throw new Error('工作台没有返回可读取的群摘要审批。')
    }
    groups = data.groups
    for (const item of data.items) items.set(item.id, item)
    cursor = data.nextCursor
    if (seenCursors.has(cursor)) throw new Error('工作台返回了重复的分页位置。')
    if (cursor) seenCursors.add(cursor)
  } while (cursor)

  return { groups, items: [...items.values()] }
}

function disclosureFor(item, groupId) {
  return item.disclosures.find(disclosure => disclosure.conversationId === groupId)
}

function isCurrentApproval(item, disclosure) {
  return disclosure?.state === 'approved' && disclosure.contentVersion === item.contentVersion
}

function pendingCount({ groups, items }) {
  return groups.reduce((count, group) => group.canApprove
    ? count + items.filter(item => !isCurrentApproval(item, disclosureFor(item, group.id))).length
    : count, 0)
}

function DisclosureCard({ group, item, disclosure, saving, onChange }) {
  const approved = isCurrentApproval(item, disclosure)
  const canRevoke = Boolean(disclosure && disclosure.state !== 'revoked')
  const inputId = `disclosure-${group.id}-${item.id}`

  function approve(event) {
    event.preventDefault()
    const summary = new FormData(event.currentTarget).get('summary')?.trim()
    void onChange(group, item, {
      state: 'approved', expectedVersion: disclosure?.version ?? null, contentVersion: item.contentVersion, summary,
    })
  }

  const revoke = <button className="button quiet" type="button" disabled={saving}
    onClick={() => void onChange(group, item, { state: 'revoked', expectedVersion: disclosure.version })}>撤销本群审批</button>

  return <form className="panel stack" data-form="group-disclosure" data-id={item.id} onSubmit={approve}>
    <div className="section-head">
      <div><h3>{item.title}</h3><p className="small muted">{item.ownerName} · 内容版本 {item.contentVersion}</p></div>
      <span className="chip" data-tone={approved ? 'green' : canRevoke ? 'amber' : 'gray'}>
        {approved ? '当前版本已审批' : canRevoke ? '旧版本审批已失效' : '未审批'}
      </span>
    </div>
    {group.canApprove ? <>
      <label className="field" htmlFor={inputId}>本群可见摘要
        <textarea className="input" id={inputId} name="summary" rows="2" maxLength={200} required
          defaultValue={approved ? disclosure.summary : item.title} disabled={saving} />
        <small>仅披露此摘要。本操作不改变网页可见范围。</small>
      </label>
      <div className="inline">
        <button className="button secondary" type="submit" disabled={saving}>{approved ? '更新本群审批' : '审批本群摘要'}</button>
        {canRevoke && revoke}
      </div>
    </> : <>
      <div className="channel-approved-summary">
        <strong>{approved ? '当前获批摘要' : '原审批摘要'}</strong><p>{disclosure.summary}</p>
      </div>
      {revoke}
    </>}
  </form>
}

function DisclosurePanel({ group, headingId, children }) {
  return <section className="panel stack" aria-labelledby={headingId}>
    <div className="section-head">
      <div><h2 id={headingId}>群内披露审批</h2>
        <p className="small muted">接收消息后单独审核要披露的摘要。审批只对当前群和当前内容版本有效。</p></div>
      <span className="chip" data-tone={group ? 'blue' : 'gray'}>{group?.label ?? '企业微信群聊'}</span>
    </div>
    <p className="banner" data-tone="info">群内仅回复获批摘要。发起查询的成员须具备该事项的查看权限。</p>
    {children}
  </section>
}

export function GroupDisclosures({
  workspace, csrfToken, describeError, onGoConnections, onFeedback, onPendingCount, active, connectionsRevision,
}) {
  const workspaceId = workspace.id
  const canDisclose = workspace.permissions?.includes('items:disclose') ?? false
  const [view, setView] = useState(null)
  const [reload, setReload] = useState(0)
  const [saving, setSaving] = useState(false)
  const submitting = useRef(false)

  useEffect(() => {
    if (!canDisclose) return undefined
    const controller = new AbortController()
    setView(null)
    void readGroupDisclosures(workspaceId, controller.signal).then(
      data => { if (!controller.signal.aborted) setView({ data }) },
      error => { if (!controller.signal.aborted) setView({ error: describeError(error) }) },
    )
    return () => controller.abort()
  }, [workspaceId, canDisclose, active, connectionsRevision, reload, describeError])

  useEffect(() => {
    onPendingCount(canDisclose && view?.data ? pendingCount(view.data) : 0)
  }, [view, canDisclose, onPendingCount])

  function refresh() {
    setView(null)
    setReload(value => value + 1)
  }

  async function changeDisclosure(group, item, body) {
    if (submitting.current || !canDisclose || !view?.data) return
    if (body.state === 'approved') {
      if (!group.canApprove) return
      if (!body.summary) {
        onFeedback('warning', '披露摘要需为 1 至 200 个字符。')
        return
      }
    }

    submitting.current = true
    setSaving(true)
    try {
      await requestJson(itemPath(workspaceId, item.id, `/disclosures/${encodeURIComponent(group.id)}`), {
        method: 'PUT', body, csrfToken,
      })
      onFeedback('success', body.state === 'approved' ? '群内披露审批已更新。' : '群内披露审批已撤销。')
      refresh()
    } catch (error) {
      if (error.code === 'VERSION_CONFLICT') {
        onFeedback('warning', '事项内容或群摘要审批已更新。请核对最新内容后再操作。')
        refresh()
      } else {
        onFeedback('danger', describeError(error))
        if ([403, 404, 409].includes(error.status) || error.name === 'NetworkError') refresh()
      }
    } finally {
      submitting.current = false
      setSaving(false)
    }
  }

  const empty = <div className="empty">当前身份没有可审批的已确认事项。</div>
  const showConnections = <button className="button secondary compact" type="button" onClick={onGoConnections}>
    查看连接状态</button>
  if (!canDisclose) return <DisclosurePanel headingId="group-disclosure-title">{empty}</DisclosurePanel>
  if (!view) return <DisclosurePanel headingId="group-disclosure-title">
    <p className="empty" role="status">正在读取群摘要审批…</p>
  </DisclosurePanel>
  if (view.error) return <DisclosurePanel headingId="group-disclosure-title">
    <div className="banner" data-tone="danger" role="alert">{view.error}{' '}
      <button className="button secondary compact" type="button" onClick={refresh}>重新读取</button></div>
  </DisclosurePanel>

  const { groups, items } = view.data
  if (!groups.length) return <DisclosurePanel headingId="group-disclosure-title">
    <div className="banner" data-tone="warning">当前没有配置企业微信群聊会话。 {showConnections}</div>{empty}
  </DisclosurePanel>

  return <div className="stack" aria-busy={saving}>
    {groups.map((group, index) => {
      const headingId = index === 0 ? 'group-disclosure-title' : `group-disclosure-title-${index + 1}`
      const groupItems = items.map(item => ({ item, disclosure: disclosureFor(item, group.id) }))
        .filter(({ disclosure }) => group.canApprove || (disclosure && disclosure.state !== 'revoked'))
      const blockedReason = group.connectionStatus === 'enabled'
        ? '当前授权群未开放查询，无法新增或更新群摘要审批。'
        : `当前企业微信状态为${connectionStatusLabels[group.connectionStatus] ?? '不可用'}，无法新增或更新群摘要审批。`
      return <DisclosurePanel key={group.id} group={group} headingId={headingId}>
        {!group.canApprove && <div className="banner" data-tone="warning">{blockedReason} {showConnections}</div>}
        {groupItems.length === 0 ? empty : groupItems.map(({ item, disclosure }) =>
          <DisclosureCard key={item.id} group={group} item={item} disclosure={disclosure} saving={saving}
            onChange={changeDisclosure} />)}
      </DisclosurePanel>
    })}
  </div>
}
