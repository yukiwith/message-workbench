import React, { useEffect, useRef, useState } from 'react'
import { formatDateTime } from './time.js'
import { ConnectionOverview } from './connections.jsx'
import { Icon } from './workbench.jsx'
import { hasPendingDataOperation, useWorkspaceData } from './workspace-data.js'
import { WorkspaceDataDialog } from './workspace-data-dialog.jsx'

const timeZones = [
  ['Asia/Shanghai', '中国标准时间'],
  ['Asia/Tokyo', '日本标准时间'],
  ['UTC', '协调世界时'],
]
const timeZoneLabels = new Map(timeZones)

function optionsForTimeZone(value) {
  return timeZoneLabels.has(value) ? timeZones : [...timeZones, [value, value]]
}

function workspaceValues(workspace) {
  return {
    id: workspace?.id ?? '',
    name: workspace?.name ?? '',
    timeZone: workspace?.timeZone || 'Asia/Shanghai',
    version: workspace?.version,
    role: workspace?.role,
  }
}

function useWorkspaceDraft(workspace) {
  const [draft, setDraft] = useState(() => workspaceValues(workspace))
  const savedRef = useRef(workspaceValues(workspace))

  useEffect(() => {
    const previous = savedRef.current
    const next = workspaceValues(workspace)
    if (next.id !== previous.id) {
      setDraft(next)
    } else {
      setDraft(current => ({
        ...current,
        id: next.id,
        name: current.name === previous.name ? next.name : current.name,
        timeZone: current.timeZone === previous.timeZone ? next.timeZone : current.timeZone,
        version: next.version,
        role: next.role,
      }))
    }
    savedRef.current = next
  }, [workspace?.id, workspace?.name, workspace?.timeZone, workspace?.version, workspace?.role])

  const visibleDraft = draft.id === workspace?.id ? draft : workspaceValues(workspace)
  function updateDraft(update) {
    setDraft(current => {
      const base = current.id === workspace?.id ? current : workspaceValues(workspace)
      return typeof update === 'function' ? update(base) : { ...base, ...update }
    })
  }
  return [visibleDraft, updateDraft]
}

function errorMessage(error, describeError) {
  try {
    const described = describeError?.(error)
    if (typeof described === 'string' && described.trim()) return described
  } catch {
    // Keep the form usable if a host error formatter fails.
  }
  return error instanceof Error && error.message
    ? error.message
    : '保存失败。当前输入已保留，请检查后重试。'
}

function useWorkspaceSave(workspace, onSaveWorkspace, describeError) {
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState(null)
  const busyRef = useRef(false)
  const currentWorkspaceRef = useRef(workspace)
  currentWorkspaceRef.current = workspace

  useEffect(() => {
    setFeedback(null)
    setSaving(false)
  }, [workspace?.id])

  async function save(changes) {
    if (!workspace || workspace.role !== 'admin' || busyRef.current) return false
    busyRef.current = true
    setSaving(true)
    setFeedback(null)
    const workspaceId = workspace.id
    try {
      await onSaveWorkspace(changes)
      const stillCurrent = currentWorkspaceRef.current?.id === workspaceId
      if (stillCurrent) {
        setFeedback({ tone: 'success', message: '工作区设置已保存。' })
      }
      return stillCurrent
    } catch (error) {
      if (currentWorkspaceRef.current?.id === workspaceId) {
        setFeedback({ tone: 'danger', message: errorMessage(error, describeError) })
      }
      return false
    } finally {
      busyRef.current = false
      setSaving(false)
    }
  }

  return { saving, feedback, setFeedback, save }
}

function SectionHeading({ id, icon, title, description, tone }) {
  return (
    <header className="setup-section-head">
      <span className="setup-section-icon" data-tone={tone}><Icon name={icon} /></span>
      <div>
        <h2 id={id}>{title}</h2>
        <p>{description}</p>
      </div>
    </header>
  )
}

function StatusChip({ tone = 'gray', children }) {
  return <span className="chip" data-tone={tone}>{children}</span>
}

function SaveFeedback({ feedback, id }) {
  if (!feedback) return null
  return <p className="banner" data-tone={feedback.tone} id={id} role={feedback.tone === 'danger' ? 'alert' : 'status'}>
    {feedback.message}
  </p>
}

function accountName(user) {
  return user?.displayName || user?.username || '当前登录账户'
}

export function LocalSetupPage({ workspace, user, onSaveWorkspace, onSelectSection, onOpenDemo, describeError }) {
  const [draft, setDraft] = useWorkspaceDraft(workspace)
  const { saving, feedback, setFeedback, save } = useWorkspaceSave(workspace, onSaveWorkspace, describeError)
  if (!workspace) return <p className="banner" data-tone="warning" role="status">当前没有可配置的工作区。</p>

  const canManage = workspace.role === 'admin'
  const nameChanged = draft.name.trim() !== workspace.name
  const timeZoneChanged = draft.timeZone !== workspace.timeZone
  const dirty = nameChanged || timeZoneChanged
  const nameValid = Boolean(draft.name.trim())
  const activeTimeZones = optionsForTimeZone(draft.timeZone)

  async function submit(event) {
    event.preventDefault()
    if (!canManage || saving || !dirty || !nameValid) return
    const changes = {}
    if (nameChanged) changes.name = draft.name.trim()
    if (timeZoneChanged) changes.timeZone = draft.timeZone
    const succeeded = await save(changes)
    if (succeeded) setDraft(current => ({ ...current, ...changes }))
  }

  const summaryName = draft.name.trim() || '待填写'
  const saveTone = dirty ? 'amber' : 'green'
  const saveLabel = !dirty ? '已保存' : '有未保存更改'

  return (
    <div className="local-setup">
      <header className="page-heading">
        <div>
          <h1>本地配置</h1>
          <p>设置当前工作区名称和显示时区，整理方式与连接状态在下方查看。</p>
        </div>
      </header>
      {!canManage && <p className="banner" data-tone="warning" role="status">
        当前账号 {accountName(user)} 在此工作区为成员，只能查看配置。修改由工作区管理员完成。
      </p>}
      <form className="setup-layout" aria-labelledby="live-setup-workspace-title" onSubmit={submit}>
        <div className="setup-fields">
          <section className="panel setup-section" aria-labelledby="live-setup-workspace-title">
            <SectionHeading id="live-setup-workspace-title" icon="web" title="工作区基础信息" description="修改范围仅限当前工作区。" />
            <div className="field-grid">
              <label className="field" htmlFor="live-setup-name">
                工作区名称
                <input className="input" id="live-setup-name" name="name" value={draft.name} maxLength={40} required
                  disabled={!canManage || saving} aria-describedby="live-setup-name-help"
                  onChange={event => { setFeedback(null); setDraft(current => ({ ...current, name: event.target.value })) }} />
                <small id="live-setup-name-help">名称只会更新当前工作区。</small>
              </label>
              <label className="field" htmlFor="live-setup-time-zone">
                工作区时区
                <select className="input" id="live-setup-time-zone" name="timeZone" value={draft.timeZone}
                  disabled={!canManage || saving} aria-describedby="live-setup-zone-help"
                  onChange={event => { setFeedback(null); setDraft(current => ({ ...current, timeZone: event.target.value })) }}>
                  {activeTimeZones.map(([zone, label]) => <option key={zone} value={zone}>{label} · {zone}</option>)}
                </select>
                <small id="live-setup-zone-help">时区用于工作区事项、原文时间和日历显示。</small>
              </label>
            </div>
            <details className="setup-hints">
              <summary>本机启动与数据目录（默认值参考）</summary>
              <dl className="setup-runtime">
                <div><dt>默认监听地址</dt><dd><code>127.0.0.1</code></dd></div>
                <div><dt>Windows 默认数据目录</dt><dd><code>%LOCALAPPDATA%\MessageWorkbench</code></dd></div>
              </dl>
              <p>目录和端口以本机启动时的实际配置为准。当前页面只更新所选工作区名称与时区。</p>
            </details>
          </section>

          <section className="panel setup-section" aria-labelledby="live-setup-organizer-title">
            <SectionHeading id="live-setup-organizer-title" icon="review" title="整理方式" description="当前工作区使用人工复核流程。" />
            <div className="setup-options" role="group" aria-label="当前整理方式">
              <div className="setup-option" aria-current="true">
                <span className="workspace-role-avatar" aria-hidden="true"><Icon name="review" /></span>
                <span className="setup-option-copy"><strong>人工复核 <StatusChip tone="green">当前方式</StatusChip></strong><span>消息会先保存为原文，再由有权限的成员确认类别和字段。</span></span>
              </div>
              <div className="setup-ai-note">
                <span><strong>离线模型预设与样例</strong><br />仅供原型演示，不会连接线上模型或读取真实工作区数据。</span>
                <button className="button secondary" type="button" onClick={() => onOpenDemo?.('setup')}>打开整理演示</button>
              </div>
            </div>
          </section>

          <section className="panel setup-section" aria-labelledby="live-setup-channels-title">
            <div className="setup-channel-heading">
              <SectionHeading id="live-setup-channels-title" icon="link" title="消息渠道" description="连接授权与会话范围在渠道连接页查看和管理。" />
              <button className="button secondary" type="button" onClick={() => onSelectSection?.('channels')}>查看渠道连接</button>
            </div>
            <ConnectionOverview workspaceId={workspace.id} describeError={describeError} />
          </section>
        </div>

        <aside className="panel stack setup-summary" aria-labelledby="live-setup-summary-title">
          <h2 id="live-setup-summary-title">当前工作区</h2>
          <ul className="setup-checks" aria-label="工作区设置摘要">
            <li className="setup-check"><span>工作区</span><StatusChip tone={nameValid ? 'blue' : 'amber'}>{summaryName}</StatusChip></li>
            <li className="setup-check"><span>工作区时区</span><StatusChip>{timeZoneLabels.get(draft.timeZone) || draft.timeZone}</StatusChip></li>
            <li className="setup-check"><span>整理方式</span><StatusChip tone="green">人工复核</StatusChip></li>
            <li className="setup-check"><span>配置保存</span><StatusChip tone={saveTone}>{saveLabel}</StatusChip></li>
          </ul>
          <SaveFeedback feedback={feedback} id="live-setup-feedback" />
          <div className="setup-summary-actions">
            <button className={`button ${canManage && dirty && !saving && nameValid ? 'primary' : 'secondary'}`} type="submit" disabled={!canManage || saving || !dirty || !nameValid}>
              {saving ? '正在保存…' : dirty ? '保存更改' : '已保存'}
            </button>
          </div>
        </aside>
      </form>
    </div>
  )
}

const settingsTimeZones = [
  ['Asia/Shanghai', '北京时间'],
  ['Asia/Tokyo', '东京'],
  ['America/Los_Angeles', '洛杉矶'],
  ['UTC', '协调世界时'],
]
const retentionKinds = { todo: '待办', schedule: '日程', notification: '通知' }
const dayMs = 24 * 60 * 60 * 1000

function WorkspaceRetention({ workspace, retention, error, onRetry }) {
  const policy = retention?.policy || workspace.retention
  const count = retention?.expiringCount || 0
  const warningDays = retention?.warningDays
  const upcoming = retention?.expiringItems || []
  return (
    <div id="retention-group">
      {retention ? <details className="study-upcoming" id="upcoming-disclosure" data-attention={count ? 'active' : 'quiet'}>
        <summary className="study-upcoming-summary">
          <Icon name="clock" />
          <span className="study-upcoming-copy">
            <strong id="upcoming-summary">{count ? `${count} 项临期事项` : `未来 ${warningDays} 天暂无临期事项`}</strong>
            {count > 0 && <span>未来 {warningDays} 天 · 按到期时间排序</span>}
          </span>
          <span className="study-upcoming-action"><span>查看事项</span><Icon name="right" /></span>
        </summary>
        <div id="upcoming-items" className="study-upcoming-list" aria-live="polite">
          {upcoming.map(item => {
            const days = Math.ceil((Date.parse(item.expiresAt) - Date.now()) / dayMs)
            return <article key={item.itemId} className="p507-upcoming-row" data-item-id={item.itemId} data-expires-at={item.expiresAt}>
              <div className="p507-upcoming-copy">
                <strong>{item.title}</strong>
                <span>{retentionKinds[item.kind] || '事项'} · <time dateTime={item.expiresAt}>{
                  formatDateTime(item.expiresAt, workspace.timeZone, { dateStyle: 'short', timeStyle: 'short' })
                }</time></span>
              </div>
              <span className="p507-days-left">{days > 0 ? `${days} 天后到期` : '已到期'}</span>
            </article>
          })}
          {!count && <p className="p507-empty">当前没有可查看的临期事项。</p>}
          {count > upcoming.length && <p className="p507-empty">已显示最早到期的 {upcoming.length} 项。</p>}
        </div>
      </details> : <p className="p507-empty" role="status">
        {error ? <>无法读取临期事项。{error} <button className="quiet-link" type="button" onClick={onRetry}>重新读取</button></>
          : '正在读取临期事项…'}
      </p>}

      {policy && <>
        <div className="study-setting-row" id="retention-default">
          <div className="study-setting-label"><h3>默认留存</h3><p>从收到原文起计算，涵盖相关事项。</p></div>
          <strong className="study-value numbers">{policy.businessDays} 天</strong>
        </div>
        {retention && <details className="study-rules" id="full-retention">
          <summary>留存规则<Icon name="right" /></summary>
          <dl>
            <div><dt>待办和日程</dt><dd>完成或结束后再保留 {policy.activeGraceDays} 天，最长保留至收件后 {policy.activeMaxDays} 天。</dd></div>
            <div><dt>审计</dt><dd>{policy.auditDays} 天</dd></div>
            <div><dt>备份保留策略</dt><dd>{policy.backupDays} 天</dd></div>
            <div><dt>已清除的来源</dt><dd>{policy.replayGuardDays} 天内阻止同一来源再次入箱。</dd></div>
          </dl>
        </details>}
      </>}
    </div>
  )
}

function WorkspaceTimeZone({ workspace, onSaveWorkspace, describeError }) {
  const [draft, setDraft] = useWorkspaceDraft(workspace)
  const { saving, feedback, setFeedback, save } = useWorkspaceSave(workspace, onSaveWorkspace, describeError)
  const zoneSelectRef = useRef(null)
  const previewInstant = useRef(null)
  const canManage = workspace.role === 'admin'
  const dirty = draft.timeZone !== workspace.timeZone
  const choices = settingsTimeZones.some(([zone]) => zone === draft.timeZone)
    ? settingsTimeZones : [...settingsTimeZones, [draft.timeZone, draft.timeZone]]

  useEffect(() => {
    if (!saving && feedback?.tone === 'success') zoneSelectRef.current?.focus({ preventScroll: true })
  }, [saving, feedback])

  async function submit(event) {
    event.preventDefault()
    if (!canManage || saving || !dirty) return
    await save({ timeZone: draft.timeZone })
  }

  function cancel() {
    setFeedback(null)
    setDraft({ timeZone: workspace.timeZone })
    zoneSelectRef.current?.focus({ preventScroll: true })
  }

  return (
    <section className="study-section" id="display-section" aria-labelledby="display-title">
      <h2 id="display-title">显示设置</h2>
      <form className="study-setting-row" id="timezone-form" onSubmit={submit}>
        <div className="study-setting-label">
          <h3><label htmlFor="live-workspace-time-zone">工作区时区</label></h3>
          <p id="timezone-description">影响原文时间、事项日期和日历显示。</p>
        </div>
        <select className="input" id="live-workspace-time-zone" name="timeZone" ref={zoneSelectRef}
          value={draft.timeZone} disabled={!canManage || saving} aria-describedby="timezone-description"
          onChange={event => {
            previewInstant.current = new Date().toISOString()
            setFeedback(null)
            setDraft({ timeZone: event.target.value })
          }}>
          {choices.map(([zone, label]) => <option key={zone} value={zone}>{label === zone ? zone : `${label} · ${zone}`}</option>)}
        </select>
        {canManage && dirty && <div className="study-timezone-edit" id="timezone-edit-actions">
          {previewInstant.current && <p>时间预览 <time className="numbers" dateTime={previewInstant.current}>
            {formatDateTime(previewInstant.current, draft.timeZone, { dateStyle: 'short', timeStyle: 'short' })}
          </time></p>}
          <div className="study-actions">
            <button className="button secondary" type="button" id="timezone-cancel" disabled={saving} onClick={cancel}>取消</button>
            <button className="button primary" type="submit" id="timezone-save" disabled={saving}>{saving ? '正在保存…' : '保存时区'}</button>
          </div>
        </div>}
        <p id="timezone-status" className="study-status" role="status" data-tone={feedback?.tone}>
          {feedback?.tone === 'success' ? '工作区时区已保存。' : feedback?.message}
        </p>
      </form>
    </section>
  )
}

export function WorkspaceSettingsPage({ workspace, userId, csrfToken, operationCache, onSaveWorkspace, onPurgeSucceeded, describeError }) {
  const data = useWorkspaceData({ workspace, userId, csrfToken, operationCache, onPurgeSucceeded, describeError })
  if (!workspace) return <p className="banner" data-tone="warning" role="status">当前没有可查看的工作区。</p>

  const exported = data.entries.export?.operation
  const purged = data.entries.purge?.operation
  const exportPending = hasPendingDataOperation(data.entries.export)
  const purgePending = hasPendingDataOperation(data.entries.purge)
  const pageFeedback = data.dialog.mode ? null : data.dialog.feedback

  function exportAction() {
    if (exportPending) data.retry('export')
    else data.show('export')
  }

  function purgeAction() {
    if (purgePending) data.retry('purge')
    else data.show('purge')
  }

  return (
    <>
      <header className="study-heading">
        <h1 id="page-title">工作区设置</h1>
        <p><strong id="workspace-data-name">{workspace.name}</strong><span aria-hidden="true"> / </span> 数据管理与显示设置</p>
      </header>
      <section className="study-section" id="data-section" aria-labelledby="data-title">
        <h2 id="data-title">工作区数据</h2>
        <WorkspaceRetention workspace={workspace} retention={data.retention} error={data.retentionError} onRetry={data.reloadRetention} />
        <div className="study-setting-row study-setting-divider">
          <div className="study-setting-label"><h3>导出记录</h3><p>将你可查看的原文、事项和历史保存为 JSON。</p></div>
          {data.canManage ? <>
            <div id="export-actions" className="study-actions">
              <button className="button secondary" type="button" onClick={exportAction}
                disabled={Boolean(data.processingKind && (!exportPending || data.processingKind !== 'export'))}>
                {exportPending ? '查看导出进度' : '导出可查看记录'}
              </button>
            </div>
            <div id="export-status" className="study-status" aria-live="polite">
              {data.exportReady && <section className="p507-status-card" aria-label="导出已生成">
                <strong>导出已生成 · {exported.result.recordCount} 条记录</strong>
                <p>{formatDateTime(exported.result.expiresAt, workspace.timeZone, { dateStyle: 'short', timeStyle: 'short' })} 前可领取。</p>
                <button className="button primary compact" type="button" disabled={data.dialog.busy} onClick={data.download}>下载 JSON</button>
              </section>}
              {data.exportWarning && <div className="banner" data-tone="warning" role="status">{data.exportWarning}</div>}
              {exported?.problem && <div className="banner" data-tone="danger" role="status">{exported.problem.detail}</div>}
              {pageFeedback?.kind === 'export' && !exported?.problem && <div className="banner" data-tone={pageFeedback.tone} role="status">{pageFeedback.message}</div>}
            </div>
          </> : <p id="management-access" className="study-status">导出和清除由有数据管理权限的成员操作。</p>}
        </div>
      </section>

      <WorkspaceTimeZone workspace={workspace} onSaveWorkspace={onSaveWorkspace} describeError={describeError} />

      {data.canManage && <section className="study-section study-danger" id="danger-section" aria-labelledby="danger-title">
        <h2 id="danger-title">危险操作</h2>
        <div className="study-setting-row">
          <div className="study-setting-label"><h3>清除工作区数据</h3><p>删除本工作区的业务记录。成员和连接设置会保留。</p></div>
          <div id="purge-actions" className="study-actions">
            <button className={`button ${purgePending ? 'secondary' : 'danger'}`} type="button" onClick={purgeAction}
              disabled={Boolean(data.processingKind && (!purgePending || data.processingKind !== 'purge'))}>
              {purgePending ? '查看清除进度' : '清除工作区数据'}
            </button>
          </div>
          <div id="purge-status" className="study-status" aria-live="polite">
            {purged?.state === 'succeeded' && <section className="p507-status-card" aria-label="清除结果">
              <strong>已清除「{workspace.name}」的业务数据</strong>
              <p>审计编号 {purged.result.auditId}。成员和连接设置已保留。</p>
              {purged.result.backupReviewRequired && <div className="banner" data-tone="warning" role="status">有历史备份待核对。恢复前须重新应用本次清除记录。</div>}
            </section>}
            {purged?.problem && <div className="banner" data-tone="danger" role="status">{purged.problem.detail}</div>}
            {pageFeedback?.kind === 'purge' && !purged?.problem && <div className="banner" data-tone={pageFeedback.tone} role="status">{pageFeedback.message}</div>}
          </div>
        </div>
      </section>}

      <footer className="study-footer">
        <a href="/prototype/index.html#workspace" target="_blank" rel="noopener noreferrer">打开完整离线原型</a>
      </footer>
      <WorkspaceDataDialog {...data.dialog} />
    </>
  )
}
