const integratedRoot = document.querySelector('[data-integrated-workspace-settings]')
const integratedMode = Boolean(integratedRoot)
if (integratedRoot) integratedRoot.hidden = true
const demoPassword = integratedMode ? 'p508-demo' : 'p507-demo'
const retentionPolicy = Object.freeze({ warningDays: 14 })
const isVisualStudy = document.body.dataset.settingsDesign === 'visual-study' || integratedMode
const demoPermissions = Object.freeze({
  林宁: ['data:manage', 'items:disclose'],
  周岚: [],
})

const workspaces = [
  {
    id: 'release',
    name: '发布工作区',
    members: ['林宁', '周岚'],
    connections: ['企业微信智能机器人', '个人微信 ClawBot'],
    backupReviewRequired: true,
    messages: [
      {
        id: 'release-01', title: '确认预发布包版本', owner: '林宁', visibility: 'workspace', kind: '待办', remainingDays: 7, expiresAt: '2026-12-28T18:00:00+08:00',
        source: '今天 18:00 前请在群里确认预发布包版本。',
        item: { action: '确认预发布包版本', status: '未完成' },
        candidate: [{ version: 2, title: '确认预发布包版本' }],
        history: [{ action: '人工确认', actor: '林宁', at: '2026-12-18T10:15:00+08:00' }],
        disclosure: { group: '发布测试群', summary: '确认预发布包版本 · 今天 18:00 前' },
        pendingReply: null,
      },
      {
        id: 'release-02', title: '整理测试环境构建日志', owner: '林宁', visibility: 'private', kind: '待办', remainingDays: 12, expiresAt: '2027-01-02T17:00:00+08:00',
        source: '请把测试环境构建日志发给陈工，今天 17:00 前完成。',
        item: { action: '整理测试环境构建日志', status: '未完成' },
        candidate: [],
        history: [{ action: '原文入箱', actor: '林宁', at: '2026-12-18T09:45:00+08:00' }],
        disclosure: null,
        pendingReply: { target: '项目成员私聊', state: '待核对' },
      },
      {
        id: 'release-03', title: '核对回归结果', owner: '周岚', visibility: 'private', kind: '待办', remainingDays: 4, expiresAt: '2026-12-25T18:00:00+08:00',
        source: '请核对回归结果并整理反馈。',
        item: { action: '核对回归结果', status: '未完成' },
        candidate: [],
        history: [],
        disclosure: null,
        pendingReply: null,
      },
      {
        id: 'release-04', title: '发布窗口调整', owner: '周岚', visibility: 'workspace', kind: '通知', remainingDays: null, expiresAt: null,
        source: '发布窗口调整为周五 21:00。',
        item: { summary: '发布窗口调整为周五 21:00' },
        candidate: [],
        history: [{ action: '原文入箱', actor: '周岚', at: '2026-12-18T11:20:00+08:00' }],
        disclosure: { group: '发布测试群', summary: '发布窗口调整为周五 21:00' },
        pendingReply: null,
      },
    ],
    drafts: 1,
    stagedExports: 1,
  },
  {
    id: 'personal',
    name: '个人工作区',
    members: ['林宁', '周岚'],
    connections: ['个人微信 ClawBot'],
    backupReviewRequired: false,
    messages: [
      {
        id: 'personal-01', title: '准备个人预约', owner: '林宁', visibility: 'private', kind: '日程', remainingDays: 18, expiresAt: '2027-01-08T15:00:00+08:00',
        source: '周五下午准备预约。',
        item: { startAt: '周五 15:00', status: '未结束' },
        candidate: [],
        history: [],
        disclosure: null,
        pendingReply: null,
      },
      {
        id: 'personal-02', title: '补充会议资料', owner: '周岚', visibility: 'private', kind: '待办', remainingDays: 9, expiresAt: '2026-12-30T18:00:00+08:00',
        source: '补充会议资料并发给项目组。',
        item: { action: '补充会议资料', status: '未完成' },
        candidate: [],
        history: [],
        disclosure: null,
        pendingReply: null,
      },
    ],
    drafts: 0,
    stagedExports: 0,
  },
]

const state = {
  workspaceId: 'release',
  userName: '林宁',
  timeZone: 'Asia/Shanghai',
  zoneDraft: 'Asia/Shanghai',
  timeZones: { release: 'Asia/Shanghai', personal: 'Asia/Shanghai' },
  zoneDrafts: { release: 'Asia/Shanghai', personal: 'Asia/Shanghai' },
  zoneSaveErrors: { release: false, personal: false },
  zoneSaveBusy: false,
  dialogMode: null,
  dialogInvoker: null,
  dialogBusy: false,
  token: null,
  exportJob: null,
  purgeResult: null,
  auditSequence: 1,
  toastTimer: 0,
}

function findElement(selector) {
  return (integratedRoot ?? document).querySelector(selector)
}

const elements = {
  workspacePicker: findElement(integratedMode ? '#draft-settings-workspace-picker' : '#workspace-picker'),
  workspaceDataName: findElement('#workspace-data-name'),
  currentIdentityName: findElement('#current-identity-name'),
  currentIdentityRole: findElement('#current-identity-role'),
  currentIdentityAvatar: findElement('#current-identity-avatar'),
  upcomingDisclosure: findElement('#upcoming-disclosure'),
  upcomingSummary: findElement('#upcoming-summary'),
  upcomingCaption: findElement('#upcoming-caption'),
  upcomingItems: findElement('#upcoming-items'),
  managementAccess: findElement('#management-access'),
  exportActions: findElement('#export-actions'),
  exportStatus: findElement('#export-status'),
  purgeActions: findElement('#purge-actions'),
  purgeStatus: findElement('#purge-status'),
  dangerSection: findElement('#danger-section'),
  roleOptions: findElement('#role-options'),
  timezoneForm: findElement('#timezone-form'),
  timezoneSelect: findElement('#timezone-select'),
  timezonePreview: findElement('#timezone-preview'),
  timezonePreviewRow: findElement('#timezone-preview-row'),
  timezoneEditActions: findElement('#timezone-edit-actions'),
  timezoneCancel: findElement('#timezone-cancel'),
  timezoneStatus: findElement('#timezone-status'),
  timezoneSave: findElement('#timezone-save'),
  simulateZoneError: findElement('#simulate-zone-error'),
  dialog: findElement(integratedMode ? '#draft-settings-data-dialog' : '#dialog'),
  toast: findElement(integratedMode ? '#draft-settings-toast' : '#toast'),
  toastMessage: findElement(integratedMode ? '#draft-settings-toast-message' : '#toast-message'),
  toastClose: findElement(integratedMode ? '#draft-settings-toast-close' : '#toast-close'),
  sidebar: findElement('#sidebar'),
  menuToggle: findElement('#menu-toggle'),
  scrim: findElement('#mobile-scrim'),
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/gu, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character])
}

function currentWorkspace() {
  return workspaces.find(workspace => workspace.id === state.workspaceId)
}

function canManageData() {
  return demoPermissions[state.userName].includes('data:manage')
}

function canEditStudyTimeZone() {
  return state.userName === '林宁'
}

function canReadDisclosures() {
  return demoPermissions[state.userName].includes('items:disclose')
}

function readableMessages(workspace = currentWorkspace()) {
  return workspace.messages.filter(message => message.owner === state.userName || message.visibility === 'workspace')
}

function formatExpiry(timestamp) {
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(timestamp)
}

function renderUpcoming() {
  const messages = readableMessages().filter(message => message.remainingDays !== null && message.remainingDays <= retentionPolicy.warningDays)
  const orderedMessages = isVisualStudy
    ? [...messages].sort((left, right) => left.remainingDays - right.remainingDays)
    : messages

  if (isVisualStudy) {
    elements.upcomingSummary.textContent = messages.length
      ? `${messages.length} 项临期事项`
      : '未来 14 天暂无临期事项'
    if (elements.upcomingCaption) {
      elements.upcomingCaption.textContent = messages.length
        ? '未来 14 天 · 按到期时间排序'
        : ''
    }
    elements.upcomingDisclosure?.setAttribute('data-attention', messages.length ? 'active' : 'quiet')
  } else {
    elements.upcomingSummary.textContent = messages.length
      ? `${messages.length} 项可读事项将在 14 天内到期（查看）`
      : '暂无 14 天内到期事项'
  }

  if (!messages.length) {
    elements.upcomingItems.innerHTML = '<p class="p507-empty">当前身份没有临近到期事项。</p>'
    return
  }

  elements.upcomingItems.innerHTML = orderedMessages.map(message => `
    <article class="p507-upcoming-row" data-item-id="${escapeHtml(message.id)}" data-expires-at="${escapeHtml(message.expiresAt)}">
      <div class="p507-upcoming-copy">
        <strong>${escapeHtml(message.title)}</strong>
        <span>${escapeHtml(message.kind)} · ${escapeHtml(message.item.status || '待处理')} · ${escapeHtml(message.owner)}${message.visibility === 'workspace' ? ' · 已共享' : ''}</span>
      </div>
      <span class="p507-days-left">${message.remainingDays} 天后到期</span>
    </article>
  `).join('')
}

function renderExport() {
  if (!canManageData()) {
    elements.managementAccess.textContent = '导出和清除由有数据管理权限的成员操作。'
    elements.exportActions.innerHTML = ''
    elements.purgeActions.innerHTML = ''
    return
  }

  elements.managementAccess.textContent = ''
  elements.exportActions.innerHTML = '<button class="button secondary" type="button" data-action="start-export">导出可查看记录</button>'
  elements.purgeActions.innerHTML = '<button class="button danger" type="button" data-action="start-purge">清除工作区数据</button>'
}

function renderExportStatus() {
  if (!state.exportJob) {
    elements.exportStatus.innerHTML = ''
    return
  }

  if (state.exportJob.status === 'ready') {
    elements.exportStatus.innerHTML = `
      <section class="p507-status-card" aria-label="导出已生成">
        <strong>导出已生成 · ${state.exportJob.count} 条记录</strong>
        <p>${escapeHtml(formatExpiry(state.exportJob.expiresAt))} 前可领取。</p>
        <button class="button primary compact" type="button" data-action="download-export">下载 JSON</button>
      </section>
    `
    return
  }

  if (state.exportJob.status === 'expired') {
    elements.exportStatus.innerHTML = '<div class="banner" data-tone="warning" role="status">下载链接已过期。请重新认证并生成导出。</div>'
    return
  }

  if (state.exportJob.status === 'permission-changed') {
    elements.exportStatus.innerHTML = '<div class="banner" data-tone="warning" role="status">当前工作区或数据权限已变化。此导出已失效，请重新认证并生成。</div>'
  }
}

function renderPurge() {
  if (isVisualStudy) elements.dangerSection.hidden = !canManageData()
  if (canManageData()) return
  elements.managementAccess.textContent = '导出和清除由有数据管理权限的成员操作。'
  elements.exportActions.innerHTML = ''
  elements.purgeActions.innerHTML = ''
}

function renderPurgeStatus() {
  if (!canManageData() || !state.purgeResult || state.purgeResult.workspaceId !== state.workspaceId) {
    elements.purgeStatus.innerHTML = ''
    return
  }

  const result = state.purgeResult
  elements.purgeStatus.innerHTML = `
    <section class="p507-status-card" aria-label="清除结果">
      <strong>已清除「${escapeHtml(result.workspaceName)}」的业务数据</strong>
      <p>审计编号 ${escapeHtml(result.auditId)}。已保留 ${result.memberCount} 名成员和 ${result.connectionCount} 项连接设置。</p>
      ${result.backupReviewRequired
        ? '<div class="banner" data-tone="warning" role="status">有历史备份待核对。恢复前须重新应用本次清除记录。</div>'
        : '<p>当前演示没有待核对的历史备份。</p>'}
    </section>
  `
}

function render() {
  elements.workspaceDataName.textContent = currentWorkspace().name
  renderCurrentIdentity()
  renderUpcoming()
  renderExport()
  renderPurge()
  renderExportStatus()
  renderPurgeStatus()
  renderRoleOptions()
  renderTimeZone()
}

function renderCurrentIdentity() {
  if (!isVisualStudy) return
  const role = state.userName === '林宁' ? '管理员' : '成员'
  if (elements.currentIdentityName) elements.currentIdentityName.textContent = state.userName
  if (elements.currentIdentityRole) elements.currentIdentityRole.textContent = role
  if (elements.currentIdentityAvatar) {
    elements.currentIdentityAvatar.textContent = state.userName.slice(0, 1)
    elements.currentIdentityAvatar.dataset.role = state.userName === '林宁' ? 'admin' : 'member'
  }
}

function renderRoleOptions() {
  const roles = [
    { name: '林宁', label: '管理员', description: '可管理当前工作区数据' },
    { name: '周岚', label: '成员', description: '查看本人和共享记录' },
  ]
  elements.roleOptions.innerHTML = roles.map(role => `
    <button class="workspace-role-choice" type="button" data-action="select-role" data-value="${role.name}" aria-pressed="${role.name === state.userName}">
      <span class="workspace-role-avatar" data-role="${role.name === '林宁' ? 'admin' : 'member'}" aria-hidden="true">${role.name.slice(0, 1)}</span>
      <span class="workspace-role-copy"><strong>${role.name} <span>${role.label}</span></strong><span>${role.description}</span></span>
      ${role.name === state.userName ? '<span class="workspace-role-current">当前身份</span>' : ''}
    </button>
  `).join('')
}

function renderTimeZone() {
  const workspaceId = state.workspaceId
  if (isVisualStudy) {
    state.timeZone = state.timeZones[workspaceId]
    state.zoneDraft = state.zoneDrafts[workspaceId] ?? state.timeZone
  }
  const canEdit = !isVisualStudy || canEditStudyTimeZone()
  const displayedZone = canEdit ? state.zoneDraft : state.timeZone
  const dirty = canEdit && state.zoneDraft !== state.timeZone
  const busy = isVisualStudy && state.zoneSaveBusy
  const saveFailed = isVisualStudy && state.zoneSaveErrors[workspaceId]

  elements.timezoneSelect.value = displayedZone
  elements.timezoneSave.disabled = !canEdit || busy || !dirty
  const now = new Date()
  elements.timezonePreview.dateTime = now.toISOString()
  elements.timezonePreview.textContent = new Intl.DateTimeFormat('zh-CN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: displayedZone,
  }).format(now)
  if (isVisualStudy) {
    if (elements.timezoneEditActions) elements.timezoneEditActions.hidden = !canEdit || !dirty
    if (elements.timezonePreviewRow) elements.timezonePreviewRow.hidden = !canEdit || !dirty
    if (elements.timezoneCancel) elements.timezoneCancel.disabled = busy || !canEdit
    if (elements.simulateZoneError) elements.simulateZoneError.disabled = busy || !canEdit
    elements.timezoneSelect.disabled = busy || !canEdit
    if (elements.workspacePicker) elements.workspacePicker.disabled = busy
    elements.roleOptions.querySelectorAll('button').forEach(button => { button.disabled = busy })
    elements.timezoneStatus.textContent = busy
      ? '正在保存时区…'
      : !canEdit
        ? '时区由工作区管理员管理。'
        : saveFailed
          ? '保存失败，草稿已保留。你可以重试或取消。'
          : dirty
            ? '尚未保存，当前工作区仍使用已保存时区。'
            : ''
    elements.timezoneStatus.dataset.tone = saveFailed ? 'warning' : 'info'
    return
  }

  elements.timezoneStatus.textContent = state.zoneDraft === state.timeZone
    ? '时区已应用'
    : `当前仍使用 ${state.timeZone}`
}

function showToast(message, tone = 'info') {
  clearTimeout(state.toastTimer)
  elements.toast.className = `toast${tone === 'warning' ? ' p507-toast-warning' : tone === 'success' ? ' p507-toast-success' : ''}`
  elements.toastMessage.textContent = message
  elements.toast.hidden = false
  state.toastTimer = window.setTimeout(() => { elements.toast.hidden = true }, 4200)
}

function closeDialog() {
  if (state.dialogBusy) return
  state.dialogMode = null
  if (elements.dialog.open) elements.dialog.close()
}

function dialogHeader(title, copy) {
  const titleId = integratedMode ? 'draft-settings-dialog-title' : 'dialog-title'
  return `<header class="dialog-head"><div><h2 id="${titleId}">${escapeHtml(title)}</h2><p>${escapeHtml(copy)}</p></div><button class="button icon-only dialog-close" type="button" data-action="close-dialog" aria-label="关闭"><i class="ico ico-close" aria-hidden="true"></i></button></header>`
}

function passwordField() {
  return `<label class="field" for="confirmation-password">登录口令
    <input class="input" id="confirmation-password" name="password" type="password" autocomplete="current-password" required>
    <small>演示口令 ${demoPassword}</small>
  </label>`
}

function openDialog(mode) {
  if (state.dialogBusy) return
  if (isVisualStudy) state.dialogInvoker = document.activeElement
  state.dialogMode = mode
  renderDialog()
  if (!elements.dialog.open) elements.dialog.showModal()
}

function restoreDialogFocus() {
  if (!isVisualStudy) return
  const invoker = state.dialogInvoker
  state.dialogInvoker = null
  if (invoker?.isConnected && typeof invoker.focus === 'function') {
    invoker.focus({ preventScroll: true })
  }
}

function setDialogBusy(busy) {
  state.dialogBusy = busy
  elements.dialog.setAttribute('aria-busy', String(busy))
  elements.dialog.querySelectorAll('button, input').forEach(control => {
    control.disabled = busy
  })
}

function renderDialog() {
  if (!state.dialogMode) return

  if (state.dialogMode === 'export') {
    elements.dialog.innerHTML = `
      ${dialogHeader('导出可查看记录', currentWorkspace().name)}
      <form id="export-confirmation" class="dialog-body" novalidate>
        <div class="p507-confirm-box"><strong>${readableMessages().length} 条本人可读记录</strong><p>包含原文、事项、候选与历史；群披露按当前权限导出。</p></div>
        ${passwordField()}
        <div id="dialog-feedback" aria-live="polite"></div>
        <footer class="dialog-footer"><button class="button quiet" type="button" data-action="close-dialog">取消</button><button class="button primary" type="submit">验证并生成</button></footer>
      </form>
    `
    elements.dialog.querySelector('#confirmation-password').focus({ preventScroll: true })
    return
  }

  if (state.dialogMode === 'export-ready') {
    elements.dialog.innerHTML = `
      ${dialogHeader('导出已生成', '15 分钟内可领取 JSON。')}
      <div class="dialog-body">
        <p class="small muted">${state.exportJob.count} 条本人可读记录</p>
        <details class="p507-state-examples">
          <summary>查看下载失效状态</summary>
          <button class="button secondary compact" type="button" data-action="preview-expired">链接过期</button>
          <button class="button secondary compact" type="button" data-action="preview-permission-change">工作区或权限变化</button>
        </details>
      </div>
      <footer class="dialog-footer"><button class="button quiet" type="button" data-action="close-dialog">稍后领取</button><button class="button primary" type="button" data-action="download-export">下载 JSON</button></footer>
    `
    return
  }

  if (state.dialogMode === 'purge') {
    const workspace = currentWorkspace()
    elements.dialog.innerHTML = `
      ${dialogHeader('清除工作区数据', workspace.name)}
      <form id="purge-confirmation" class="dialog-body" novalidate>
        <section class="p507-confirm-box">
          <strong>清除范围</strong>
          <p>原文、草案、事项、证据、群披露、关联任务、待发回复和暂存导出。</p>
          <p>保留工作区、成员和连接设置。必要审计及防重放摘要按期限保留。</p>
        </section>
        <label class="field" for="confirm-workspace-name">输入完整工作区名称
          <input class="input" id="confirm-workspace-name" name="confirmName" type="text" autocomplete="off" required>
          <small>须与「${workspace.name}」完全一致。</small>
        </label>
        ${passwordField()}
        <p class="small muted">确认凭证仅使用一次。提交后显示处理结果和审计编号。</p>
        <div id="dialog-feedback" aria-live="polite"></div>
        <footer class="dialog-footer"><button class="button quiet" type="button" data-action="close-dialog">取消</button><button class="button danger" type="submit">确认清除</button></footer>
      </form>
    `
    elements.dialog.querySelector('#confirm-workspace-name').focus({ preventScroll: true })
    return
  }

  if (state.dialogMode === 'purge-running') {
    elements.dialog.innerHTML = `
      ${dialogHeader('正在清除工作区数据', currentWorkspace().name)}
      <div class="dialog-body" aria-busy="true"><div class="banner" role="status">正在处理，请稍候。</div></div>
    `
    setDialogBusy(true)
    return
  }

  if (state.dialogMode === 'purge-result') {
    const result = state.purgeResult
    elements.dialog.innerHTML = `
      ${dialogHeader('清除完成', `${result.workspaceName} · ${result.auditId}`)}
      <div class="dialog-body">
        <div class="banner" data-tone="success" role="status">工作区业务数据已清除。</div>
        <div class="p507-result-counts" aria-label="清除数量">
          <div><strong>${result.counts.messages}</strong><span>条原文及关联记录</span></div>
          <div><strong>${result.counts.drafts}</strong><span>份草案</span></div>
          <div><strong>${result.counts.items}</strong><span>项事项</span></div>
          <div><strong>${result.counts.disclosures}</strong><span>条群披露</span></div>
          <div><strong>${result.counts.replies}</strong><span>条待发回复</span></div>
          <div><strong>${result.counts.exports}</strong><span>份暂存导出</span></div>
        </div>
        <p class="small muted">已保留 ${result.memberCount} 名成员和 ${result.connectionCount} 项连接设置。</p>
        ${result.backupReviewRequired
          ? '<div class="banner" data-tone="warning" role="status">有历史备份待核对。恢复前须重新应用清除记录。</div>'
          : '<div class="banner" data-tone="success" role="status">没有待核对的历史备份。</div>'}
      </div>
      <footer class="dialog-footer"><button class="button primary" type="button" data-action="close-dialog">返回工作区设置</button></footer>
    `
  }
}

function setDialogFeedback(message, tone = 'danger') {
  const feedback = elements.dialog.querySelector('#dialog-feedback')
  if (feedback) feedback.innerHTML = `<div class="banner" data-tone="${tone}" role="status">${escapeHtml(message)}</div>`
}

function issueConfirmation(purpose) {
  state.token = { purpose, workspaceId: state.workspaceId, userName: state.userName, used: false }
}

function consumeConfirmation(purpose) {
  const token = state.token
  if (!token || token.used || token.purpose !== purpose || token.workspaceId !== state.workspaceId || token.userName !== state.userName) return false
  token.used = true
  state.token = null
  return true
}

function submitExport(form) {
  const password = new FormData(form).get('password')
  if (password !== demoPassword) {
    setDialogFeedback('口令不正确，请重新输入。')
    form.querySelector('#confirmation-password').select()
    return
  }

  issueConfirmation('data_export')
  if (!consumeConfirmation('data_export')) {
    setDialogFeedback('确认凭证已失效，请重新认证。')
    return
  }

  const request = {
    workspaceId: state.workspaceId,
    userName: state.userName,
    workspaceName: currentWorkspace().name,
    records: readableMessages().map(message => {
      const record = structuredClone(message)
      if (!canReadDisclosures()) delete record.disclosure
      return record
    }),
  }
  setDialogBusy(true)
  const submit = form.querySelector('[type="submit"]')
  submit.textContent = '正在生成…'
  form.setAttribute('aria-busy', 'true')
  setDialogFeedback('正在生成导出文件。', 'info')
  window.setTimeout(() => {
    state.exportJob = {
      status: 'ready',
      workspaceId: request.workspaceId,
      userName: request.userName,
      workspaceName: request.workspaceName,
      records: request.records,
      count: request.records.length,
      expiresAt: Date.now() + 15 * 60 * 1000,
    }
    setDialogBusy(false)
    render()
    state.dialogMode = 'export-ready'
    renderDialog()
  }, 650)
}

function downloadExport() {
  const job = state.exportJob
  if (!job) {
    showToast('没有可领取的导出文件。', 'warning')
    return
  }
  if (job.status === 'expired' || Date.now() >= job.expiresAt) {
    job.status = 'expired'
    closeDialog()
    renderExportStatus()
    showToast('下载链接已过期，请重新生成导出。', 'warning')
    return
  }
  if (job.status === 'permission-changed' || job.workspaceId !== state.workspaceId || job.userName !== state.userName || !canManageData()) {
    job.status = 'permission-changed'
    closeDialog()
    renderExportStatus()
    showToast('工作区或数据权限已变化，此导出已失效。', 'warning')
    return
  }

  const payload = {
    workspace: { id: job.workspaceId, name: job.workspaceName },
    exportedAt: new Date().toISOString(),
    records: job.records,
  }
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `workbench-${job.workspaceId}-export.json`
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  showToast(`已下载 ${job.count} 条本人可读记录。`, 'success')
}

function previewExportError(status) {
  state.exportJob.status = status
  state.exportJob.expiresAt = status === 'expired' ? Date.now() - 1 : state.exportJob.expiresAt
  closeDialog()
  renderExportStatus()
  showToast(status === 'expired' ? '已显示下载链接过期状态。' : '已显示工作区或权限变化状态。', 'warning')
}

function submitPurge(form) {
  const values = new FormData(form)
  const confirmName = values.get('confirmName')
  const password = values.get('password')
  const workspace = currentWorkspace()

  if (confirmName !== workspace.name) {
    setDialogFeedback('工作区名称不匹配，请输入完整名称。')
    form.querySelector('#confirm-workspace-name').focus()
    return
  }
  if (password !== demoPassword) {
    setDialogFeedback('口令不正确，请重新输入。')
    form.querySelector('#confirmation-password').select()
    return
  }

  issueConfirmation('data_purge')
  if (!consumeConfirmation('data_purge')) {
    setDialogFeedback('确认凭证已失效，请重新认证。')
    return
  }

  state.dialogMode = 'purge-running'
  setDialogBusy(true)
  renderDialog()
  window.setTimeout(() => {
    const counts = {
      messages: workspace.messages.length,
      drafts: workspace.drafts,
      items: workspace.messages.filter(message => message.item).length,
      disclosures: workspace.messages.filter(message => message.disclosure).length,
      replies: workspace.messages.filter(message => message.pendingReply).length,
      exports: workspace.stagedExports,
    }
    state.purgeResult = {
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      counts,
      backupReviewRequired: workspace.backupReviewRequired,
      memberCount: workspace.members.length,
      connectionCount: workspace.connections.length,
      auditId: `AUD-P507-${String(state.auditSequence).padStart(4, '0')}`,
    }
    state.auditSequence += 1
    workspace.messages = []
    workspace.drafts = 0
    workspace.stagedExports = 0
    if (integratedMode) {
      document.dispatchEvent(new CustomEvent('draft-settings-purge', { detail: { workspaceId: workspace.id } }))
    }
    if (state.exportJob?.workspaceId === workspace.id) state.exportJob.status = 'permission-changed'
    setDialogBusy(false)
    render()
    state.dialogMode = 'purge-result'
    renderDialog()
  }, 650)
}

function initializeStudyLayout() {
  if (!isVisualStudy) return
  const useRows = new URLSearchParams(window.location.search).get('layout') === 'rows'
  document.body.dataset.layout = useRows ? 'rows' : 'priority'
  if (!useRows) return

  const upcoming = elements.upcomingDisclosure
  const retentionDefault = findElement('#retention-default')
  const fullRetention = findElement('#full-retention')
  if (!upcoming?.parentNode || !retentionDefault || !fullRetention) return
  const orderedSettings = document.createDocumentFragment()
  orderedSettings.append(retentionDefault, fullRetention)
  upcoming.parentNode.insertBefore(orderedSettings, upcoming)
}

function saveStudyTimeZone() {
  if (!canEditStudyTimeZone() || state.zoneSaveBusy) return
  const workspaceId = state.workspaceId
  const draft = state.zoneDraft
  if (draft === state.timeZones[workspaceId]) return

  const simulateFailure = Boolean(elements.simulateZoneError?.checked)
  if (simulateFailure) elements.simulateZoneError.checked = false
  state.zoneDrafts[workspaceId] = draft
  state.zoneSaveErrors[workspaceId] = false
  state.zoneSaveBusy = true
  renderTimeZone()

  window.setTimeout(() => {
    if (simulateFailure) {
      state.zoneDrafts[workspaceId] = draft
      state.zoneSaveErrors[workspaceId] = true
    } else {
      state.timeZones[workspaceId] = draft
      state.zoneDrafts[workspaceId] = draft
      state.zoneSaveErrors[workspaceId] = false
    }
    state.zoneSaveBusy = false

    if (state.workspaceId === workspaceId) {
      state.timeZone = state.timeZones[workspaceId]
      state.zoneDraft = state.zoneDrafts[workspaceId]
    }
    renderTimeZone()
    if (simulateFailure) {
      elements.timezoneSave.focus({ preventScroll: true })
    } else {
      elements.timezoneSelect.focus({ preventScroll: true })
      showToast('工作区时区已保存。', 'success')
      if (integratedMode) {
        document.dispatchEvent(new CustomEvent('draft-settings-timezone', {
          detail: { workspaceId, timeZone: draft },
        }))
      }
    }
  }, 650)
}

function validTimeZone(value) {
  if (typeof value !== 'string' || !value) return false
  try {
    new Intl.DateTimeFormat('en', { timeZone: value })
    return true
  } catch {
    return false
  }
}

function ensureTimeZoneOption(timeZone) {
  if (!elements.timezoneSelect || !validTimeZone(timeZone)) return
  const existing = Array.from(elements.timezoneSelect.options).find(option => option.value === timeZone)
  if (existing) return

  const labels = {
    UTC: '协调世界时',
    'Asia/Shanghai': '北京时间',
    'Asia/Tokyo': '东京',
    'America/Los_Angeles': '洛杉矶',
  }
  const option = document.createElement('option')
  option.value = timeZone
  option.textContent = `${labels[timeZone] ?? timeZone} · ${timeZone}`
  elements.timezoneSelect.append(option)
}

function syncIntegratedWorkspace({ workspace, actorId } = {}) {
  if (!integratedRoot) return
  const requestedUser = actorId ?? state.userName
  const nextUser = requestedUser === '林宁' ? '林宁' : '周岚'
  if (!workspace || typeof workspace.id !== 'string' || !workspace.id.trim()) {
    state.userName = nextUser
    if (state.exportJob?.status === 'ready') state.exportJob.status = 'permission-changed'
    renderRoleOptions()
    return
  }

  const workspaceId = workspace.id.trim()
  let fixture = workspaces.find(item => item.id === workspaceId)
  if (!fixture) {
    fixture = {
      id: workspaceId,
      name: workspaceId,
      members: [],
      connections: [],
      backupReviewRequired: false,
      messages: [],
      drafts: 0,
      stagedExports: 0,
    }
    workspaces.push(fixture)
  }

  fixture.name = typeof workspace.name === 'string' && workspace.name.trim()
    ? workspace.name.trim()
    : workspaceId
  if (Array.isArray(workspace.members)) {
    fixture.members = workspace.members.filter(member => typeof member === 'string')
  }
  if (Array.isArray(workspace.connections)) {
    fixture.connections = workspace.connections
      .map(connection => typeof connection === 'string' ? connection : connection?.name)
      .filter(name => typeof name === 'string')
  }

  const priorTimeZone = state.timeZones[workspaceId]
  const fallbackTimeZone = validTimeZone(priorTimeZone) ? priorTimeZone : 'Asia/Shanghai'
  const nextTimeZone = validTimeZone(workspace.timeZone) ? workspace.timeZone : fallbackTimeZone
  if (priorTimeZone !== nextTimeZone) {
    state.zoneDrafts[workspaceId] = nextTimeZone
    state.zoneSaveErrors[workspaceId] = false
  } else {
    state.zoneDrafts[workspaceId] ??= nextTimeZone
  }
  state.timeZones[workspaceId] = nextTimeZone
  ensureTimeZoneOption(nextTimeZone)

  if (state.exportJob?.status === 'ready'
      && (state.exportJob.workspaceId !== workspaceId || state.exportJob.userName !== nextUser)) {
    state.exportJob.status = 'permission-changed'
  }

  state.workspaceId = workspaceId
  state.userName = nextUser
  state.timeZone = nextTimeZone
  state.zoneDraft = state.zoneDrafts[workspaceId]

  if (elements.workspacePicker) {
    let option = Array.from(elements.workspacePicker.options).find(item => item.value === workspaceId)
    if (!option) {
      option = document.createElement('option')
      option.value = workspaceId
      elements.workspacePicker.append(option)
    }
    option.textContent = fixture.name
    elements.workspacePicker.value = workspaceId
  }

  render()
}

function setNavigationOpen(open) {
  if (!elements.sidebar || !elements.menuToggle || !elements.scrim) return
  elements.sidebar.classList.toggle('is-open', open)
  elements.menuToggle.setAttribute('aria-expanded', String(open))
  elements.menuToggle.setAttribute('aria-label', open ? '关闭导航' : '打开导航')
  elements.scrim.hidden = !open
}

document.addEventListener('click', event => {
  if (integratedRoot && !integratedRoot.contains(event.target)) return
  const control = event.target.closest('[data-action]')
  const action = control?.dataset.action
  if (!action) return

  if (action === 'select-role') {
    const nextUser = control.dataset.value
    if (state.exportJob?.status === 'ready' && state.exportJob.userName !== nextUser) {
      state.exportJob.status = 'permission-changed'
    }
    state.userName = nextUser
    if (integratedMode) {
      document.dispatchEvent(new CustomEvent('draft-settings-role', { detail: { actorId: nextUser } }))
    } else render()
    if (isVisualStudy) {
      elements.roleOptions.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true })
    }
    return
  }
  if (action === 'start-export') openDialog('export')
  else if (action === 'start-purge') openDialog('purge')
  else if (action === 'close-dialog') closeDialog()
  else if (action === 'download-export') downloadExport()
  else if (action === 'preview-expired') previewExportError('expired')
  else if (action === 'preview-permission-change') previewExportError('permission-changed')
})

elements.dialog.addEventListener('submit', event => {
  event.preventDefault()
  if (event.target.id === 'export-confirmation') submitExport(event.target)
  else if (event.target.id === 'purge-confirmation') submitPurge(event.target)
})

elements.dialog.addEventListener('click', event => {
  if (event.target === elements.dialog) closeDialog()
})

elements.dialog.addEventListener('cancel', event => {
  if (state.dialogBusy) {
    event.preventDefault()
    return
  }
  state.dialogMode = null
})

elements.dialog.addEventListener('close', () => {
  state.dialogMode = null
  restoreDialogFocus()
})

elements.workspacePicker?.addEventListener('change', event => {
  if (state.zoneSaveBusy) return
  state.workspaceId = event.target.value
  state.timeZone = state.timeZones[state.workspaceId]
  state.zoneDraft = isVisualStudy
    ? (state.zoneDrafts[state.workspaceId] ?? state.timeZone)
    : state.timeZone
  if (state.exportJob?.status === 'ready' && state.exportJob.workspaceId !== state.workspaceId) {
    state.exportJob.status = 'permission-changed'
  }
  render()
  showToast(`已切换到「${currentWorkspace().name}」。`, 'info')
})

elements.timezoneSelect.addEventListener('change', event => {
  if (isVisualStudy && (!canEditStudyTimeZone() || state.zoneSaveBusy)) return
  state.zoneDraft = event.target.value
  if (isVisualStudy) {
    state.zoneDrafts[state.workspaceId] = state.zoneDraft
    state.zoneSaveErrors[state.workspaceId] = false
  }
  renderTimeZone()
})

elements.timezoneForm.addEventListener('submit', event => {
  event.preventDefault()
  if (isVisualStudy) {
    saveStudyTimeZone()
    return
  }
  state.timeZone = state.zoneDraft
  state.timeZones[state.workspaceId] = state.timeZone
  renderTimeZone()
  showToast('工作区时区已保存。', 'success')
})

elements.timezoneCancel?.addEventListener('click', () => {
  if (!isVisualStudy || state.zoneSaveBusy || !canEditStudyTimeZone()) return
  state.zoneDraft = state.timeZone
  state.zoneDrafts[state.workspaceId] = state.timeZone
  state.zoneSaveErrors[state.workspaceId] = false
  renderTimeZone()
  elements.timezoneSelect.focus({ preventScroll: true })
})

elements.menuToggle?.addEventListener('click', () => setNavigationOpen(!elements.sidebar?.classList.contains('is-open')))
elements.scrim?.addEventListener('click', () => setNavigationOpen(false))
elements.sidebar?.addEventListener('click', event => {
  if (event.target.closest('a')) setNavigationOpen(false)
})
elements.toastClose?.addEventListener('click', () => { elements.toast.hidden = true })

if (integratedRoot) {
  window.P3IntegratedWorkspaceSettings = Object.freeze({ sync: syncIntegratedWorkspace })
}
initializeStudyLayout()
render()
