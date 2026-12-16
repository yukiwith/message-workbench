import React, { useEffect, useRef, useState } from 'react'
import { formatDateTime } from './time.js'
import { ConnectionOverview } from './connections.jsx'
import { Icon } from './workbench.jsx'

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

function workspaceRoleName(workspace) {
  return workspace?.role === 'admin' ? '管理员' : '成员'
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

export function WorkspaceSettingsPage({ workspace, user, onSaveWorkspace, onSelectSection, onOpenDemo, describeError }) {
  const [draft, setDraft] = useWorkspaceDraft(workspace)
  const { saving, feedback, setFeedback, save } = useWorkspaceSave(workspace, onSaveWorkspace, describeError)
  const zoneSelectRef = useRef(null)
  const previewInstantsRef = useRef(new Map())
  if (!workspace) return <p className="banner" data-tone="warning" role="status">当前没有可查看的工作区。</p>

  const canManage = workspace.role === 'admin'
  const timeZoneChanged = draft.timeZone !== workspace.timeZone
  const activeTimeZones = optionsForTimeZone(draft.timeZone)
  if (!previewInstantsRef.current.has(workspace.id)) {
    previewInstantsRef.current.set(workspace.id, new Date().toISOString())
  }
  const nowIso = previewInstantsRef.current.get(workspace.id)
  const formattedPreview = formatDateTime(nowIso, draft.timeZone, { dateStyle: 'short', timeStyle: 'short' })
  const currentName = accountName(user)
  const currentRole = workspaceRoleName(workspace)

  async function submit(event) {
    event.preventDefault()
    if (!canManage || saving || !timeZoneChanged) return
    const succeeded = await save({ timeZone: draft.timeZone })
    if (succeeded) {
      setDraft(current => ({ ...current, timeZone: draft.timeZone }))
      zoneSelectRef.current?.focus({ preventScroll: true })
    }
  }

  return (
    <div>
      <header className="page-heading">
        <div>
          <h1>工作区设置</h1>
          <p>设置时区并查看当前登录身份在此工作区的权限。</p>
        </div>
        <div className="page-actions">
          <button className="button secondary" type="button" onClick={() => onSelectSection?.('setup')}><Icon name="web" />本地配置</button>
        </div>
      </header>
      <div className="workspace-settings">
        <section className="panel workspace-panel" aria-labelledby="live-workspace-time-title">
          <header className="workspace-panel-head">
            <span className="workspace-panel-icon"><Icon name="clock" /></span>
            <div><h2 id="live-workspace-time-title">显示时区</h2><p className="small muted">应用于工作区日期、原文时间和日历。</p></div>
          </header>
          <form className="workspace-zone-form" onSubmit={submit}>
            <label className="field" htmlFor="live-workspace-time-zone">工作区时区
              <select className="input" id="live-workspace-time-zone" ref={zoneSelectRef} value={draft.timeZone} disabled={!canManage || saving}
                aria-describedby="live-workspace-zone-help" onChange={event => { setFeedback(null); setDraft(current => ({ ...current, timeZone: event.target.value })) }}>
                {activeTimeZones.map(([zone, label]) => <option key={zone} value={zone}>{label} · {zone}</option>)}
              </select>
              <small id="live-workspace-zone-help">更改仅在保存后生效。</small>
            </label>
            <div className="workspace-zone-preview">
              <span className="small muted">演示时刻预览</span>
              <time className="numbers" dateTime={nowIso}>{formattedPreview}</time>
            </div>
            {!canManage && <p className="small muted">当前账号为成员，时区由工作区管理员修改。</p>}
            <SaveFeedback feedback={feedback} id="live-workspace-zone-feedback" />
            <div className="workspace-zone-actions">
              <span className="small muted" role="status">{timeZoneChanged ? `当前仍使用 ${timeZoneLabels.get(workspace.timeZone) || workspace.timeZone}` : '时区已应用'}</span>
              {canManage && <button className={`button ${timeZoneChanged && !saving ? 'primary' : 'secondary'}`} type="submit" disabled={saving || !timeZoneChanged}>
                {saving ? '正在保存…' : '保存时区'}
              </button>}
            </div>
          </form>
        </section>

        <section className="panel workspace-panel" aria-labelledby="live-workspace-identity-title">
          <header className="workspace-panel-head">
            <span className="workspace-panel-icon" data-tone="purple"><Icon name="user" /></span>
            <div><h2 id="live-workspace-identity-title">当前登录身份</h2><p className="small muted">账户身份由登录会话确定，此处不会切换或提升权限。</p></div>
          </header>
          <div className="workspace-role-options" aria-label="当前账户权限">
            <div className="workspace-role-choice" aria-current="true">
              <span className="workspace-role-avatar" data-role={workspace.role === 'admin' ? 'admin' : 'member'} aria-hidden="true">{[...currentName][0]}</span>
              <span className="workspace-role-copy"><strong>{currentName} <span>{currentRole}</span></strong>
                <span>{canManage ? '可管理当前工作区设置。' : '可查看当前工作区设置。'}</span></span>
              <span className="workspace-role-current">当前账号</span>
            </div>
          </div>
        </section>

        <section className="panel workspace-panel workspace-data" aria-labelledby="live-workspace-demo-title">
          <header className="workspace-panel-head">
            <span className="workspace-panel-icon" data-tone="green"><Icon name="inbox" /></span>
            <div><h2 id="live-workspace-demo-title">离线原型演示</h2><p className="small muted">身份切换、演示记录导出和清空仅在隔离的离线原型中可用。</p></div>
          </header>
          <div className="workspace-data-row">
            <div><h3>打开离线演示设置</h3><p className="small muted">演示数据与当前登录会话和真实工作区记录分开保存。</p></div>
            <button className="button secondary" type="button" onClick={() => onOpenDemo?.('workspace')}>打开工作区演示</button>
          </div>
        </section>
      </div>
    </div>
  )
}
