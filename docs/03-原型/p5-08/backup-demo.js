(() => {
  const demoPassword = 'p508-demo'
  const operationDelay = 550

  const elements = {
    create: document.querySelector('#backup-create'),
    snapshots: document.querySelector('#backup-snapshots'),
    empty: document.querySelector('#backup-empty'),
    feedback: document.querySelector('#backup-feedback'),
    dialog: document.querySelector('#backup-dialog'),
    simulate: document.querySelector('#backup-simulate'),
  }

  if (Object.values(elements).some(element => !element)) return

  function sampleSnapshots() {
    return [
      {
        id: 'snapshot-20261228-01',
        createdAt: '2026-12-28T19:40:00+08:00',
        instanceId: 'instance-demo-731',
        auditThrough: 138,
        appVersion: '0.1.0',
        schemaVersion: 11,
        sha256: 'a1'.repeat(32),
        integrity: 'ok',
        foreignKeys: 'ok',
        bytes: 8_642_560,
        counts: { workspaces: 2, memberships: 4, rawMessages: 18, items: 12 },
        valid: true,
      },
      {
        id: 'snapshot-20261220-01',
        createdAt: '2026-12-20T10:15:00+08:00',
        instanceId: 'instance-demo-731',
        auditThrough: 126,
        appVersion: '0.1.0',
        schemaVersion: 11,
        sha256: 'b2'.repeat(32),
        integrity: 'ok',
        foreignKeys: 'ok',
        bytes: 8_110_080,
        counts: { workspaces: 2, memberships: 4, rawMessages: 15, items: 10 },
        valid: true,
      },
      {
        id: 'snapshot-20261223-01',
        createdAt: '2026-12-23T08:05:00+08:00',
        instanceId: 'instance-demo-731',
        auditThrough: 129,
        appVersion: '0.1.0',
        schemaVersion: 11,
        sha256: 'c3'.repeat(32),
        integrity: 'failed',
        foreignKeys: 'unknown',
        bytes: 8_325_120,
        counts: { workspaces: 2, memberships: 4, rawMessages: 16, items: 11 },
        valid: false,
        reason: '数据库摘要与清单不一致。',
      },
    ]
  }

  const state = {
    granted: document.body.dataset.localMaintenance === 'granted',
    snapshots: [],
    dialogMode: null,
    currentSnapshot: null,
    dialogInvoker: null,
    busy: false,
    generation: 0,
    backupSequence: 2,
    restoreSequence: 0,
    restorePath: '',
    lastRestore: null,
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/gu, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character])
  }

  function formattedTime(value) {
    return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
  }

  function formatBytes(value) {
    return `${(value / 1_048_576).toFixed(1)} MB`
  }

  function setFeedback(message, tone = 'info') {
    elements.feedback.textContent = message
    elements.feedback.dataset.tone = tone
  }

  function snapshotStatus(snapshot) {
    return snapshot.valid ? '完整性与外键检查通过' : '备份需要检查'
  }

  function renderSnapshots() {
    elements.snapshots.replaceChildren()
    elements.empty.hidden = state.snapshots.length > 0
    elements.create.disabled = !state.granted || state.busy

    for (const snapshot of [...state.snapshots].sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))) {
      const row = document.createElement('li')
      row.className = 'backup-snapshot'

      const info = document.createElement('div')
      info.className = 'backup-snapshot-info'
      const time = document.createElement('time')
      time.dateTime = snapshot.createdAt
      time.textContent = formattedTime(snapshot.createdAt)
      const secondary = document.createElement('span')
      secondary.textContent = `${snapshot.id} · SQLite v${snapshot.schemaVersion} · ${formatBytes(snapshot.bytes)}`
      info.append(time, secondary)

      const status = document.createElement('span')
      status.className = 'backup-snapshot-status'
      status.dataset.tone = snapshot.valid ? 'success' : 'danger'
      status.textContent = snapshotStatus(snapshot)

      const action = document.createElement('div')
      action.className = 'backup-snapshot-action'
      const button = document.createElement('button')
      button.className = 'button secondary'
      button.type = 'button'
      button.disabled = !state.granted || state.busy
      button.dataset.snapshotId = snapshot.id
      button.dataset.backupAction = snapshot.valid ? 'preview' : 'reason'
      button.textContent = snapshot.valid ? '预演恢复' : '查看原因'
      action.append(button)

      row.append(info, status, action)
      elements.snapshots.append(row)
    }
  }

  function dialogHeader(title, copy) {
    return `<header class="dialog-head">
      <div><h2 id="backup-dialog-title">${escapeHtml(title)}</h2><p>${escapeHtml(copy)}</p></div>
      <button class="button quiet" type="button" data-backup-action="close" aria-label="关闭">关闭</button>
    </header>`
  }

  function passwordField() {
    return `<label class="field" for="backup-password">再次输入工作台登录口令
      <input class="input" id="backup-password" name="password" type="password" autocomplete="current-password"
        aria-describedby="backup-password-hint backup-password-error" required>
      <small id="backup-password-hint">原型演示口令 ${demoPassword}</small>
      <span class="backup-field-error" id="backup-password-error"></span>
    </label>`
  }

  function formFooter(cancelLabel, submitLabel, action) {
    return `<footer class="dialog-footer">
      <button class="button secondary" type="button" data-backup-action="close">${cancelLabel}</button>
      <button class="button primary" type="submit" data-backup-submit="${action}">${submitLabel}</button>
    </footer>`
  }

  function manifestDetails(snapshot) {
    const rows = [
      ['快照标识', snapshot.id],
      ['本机实例', snapshot.instanceId],
      ['创建时间', formattedTime(snapshot.createdAt)],
      ['审计序号', snapshot.auditThrough],
      ['应用版本', snapshot.appVersion],
      ['结构版本', `SQLite v${snapshot.schemaVersion}`],
      ['数据库 SHA-256', snapshot.sha256],
      ['完整性', snapshot.integrity === 'ok' ? '通过' : '需检查'],
      ['外键', snapshot.foreignKeys === 'ok' ? '通过' : '需检查'],
    ]

    return `<details class="backup-manifest">
      <summary>查看备份清单</summary>
      <dl class="backup-manifest-values">${rows.map(([label, value]) => `
        <div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('')}
      </dl>
    </details>`
  }

  function countSummary(snapshot) {
    const values = [
      ['工作区', snapshot.counts.workspaces],
      ['成员关系', snapshot.counts.memberships],
      ['原文', snapshot.counts.rawMessages],
      ['事项', snapshot.counts.items],
    ]
    return `<dl class="backup-counts">${values.map(([label, value]) => `
      <div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('')}
    </dl>`
  }

  function recoveryPath(snapshot) {
    const suffix = snapshot.id.slice(-8)
    return `C:\\Users\\<本机用户>\\AppData\\Local\\MessageWorkbench-Recovery\\recovery-${suffix}-${String(state.restoreSequence).padStart(2, '0')}`
  }

  function renderDialog() {
    const snapshot = state.currentSnapshot
    const path = snapshot ? state.restorePath : ''
    elements.dialog.setAttribute('aria-busy', String(state.busy))

    if (state.dialogMode === 'backup-confirm') {
      elements.dialog.innerHTML = `${dialogHeader('创建本机备份', '备份覆盖本机全部工作区。')}
        <form id="backup-confirm-form" novalidate>
          <div class="dialog-body">
            <p>生成一致性数据库快照和备份清单，保留 14 天。</p>
            ${passwordField()}
            <div class="backup-dialog-feedback" id="backup-dialog-feedback" aria-live="polite"></div>
          </div>
          ${formFooter('取消', '验证并创建', 'create')}
        </form>`
      focusDialogTarget('#backup-password')
      return
    }

    if (state.dialogMode === 'backup-running') {
      elements.dialog.innerHTML = `${dialogHeader('正在创建本机备份', '正在生成并校验一致性快照。')}
        <div class="dialog-body" aria-busy="true"><p class="banner" data-tone="info" role="status">请稍候。</p></div>`
      return
    }

    if (state.dialogMode === 'backup-error') {
      elements.dialog.innerHTML = `${dialogHeader('备份未完成', '未生成可用快照。')}
        <div class="dialog-body">
          <p class="banner" data-tone="danger" role="alert">磁盘可用空间不足，备份未生成。腾出空间后可重试。</p>
        </div>
        <footer class="dialog-footer">
          <button class="button secondary" type="button" data-backup-action="close">返回</button>
          <button class="button primary" type="button" data-backup-action="retry-create">重试备份</button>
        </footer>`
      focusDialogTarget('[data-backup-action="retry-create"]')
      return
    }

    if (state.dialogMode === 'backup-success') {
      const created = state.snapshots[0]
      elements.dialog.innerHTML = `${dialogHeader('本机备份已生成', formattedTime(created.createdAt))}
        <div class="dialog-body">
          <p>${escapeHtml(created.id)}</p>
          <p class="small muted">SQLite v${created.schemaVersion} · ${formatBytes(created.bytes)}</p>
          <p class="banner" data-tone="success" role="status">数据库完整性和外键检查通过。</p>
          ${manifestDetails(created)}
        </div>
        <footer class="dialog-footer"><button class="button primary" type="button" data-backup-action="close">返回备份列表</button></footer>`
      focusDialogTarget('[data-backup-action="close"]')
      return
    }

    if (state.dialogMode === 'reason') {
      elements.dialog.innerHTML = `${dialogHeader('备份需要检查', snapshot.id)}
        <div class="dialog-body">
          <p class="banner" data-tone="danger" role="alert">${escapeHtml(snapshot.reason)}</p>
          <p>此快照不能用于隔离恢复。保留原文件并核对备份清单。</p>
          ${manifestDetails(snapshot)}
        </div>
        <footer class="dialog-footer"><button class="button primary" type="button" data-backup-action="close">返回备份列表</button></footer>`
      focusDialogTarget('[data-backup-action="close"]')
      return
    }

    if (state.dialogMode === 'preview-running') {
      elements.dialog.innerHTML = `${dialogHeader('正在验证备份', snapshot.id)}
        <div class="dialog-body" aria-busy="true"><p class="banner" data-tone="info" role="status">正在检查清单、摘要、完整性和外键。</p></div>`
      return
    }

    if (state.dialogMode === 'preview-error') {
      elements.dialog.innerHTML = `${dialogHeader('无法完成恢复预演', snapshot.id)}
        <div class="dialog-body">
          <p class="banner" data-tone="danger" role="alert">快照校验失败。可重试校验或选择另一份快照。</p>
          ${manifestDetails(snapshot)}
        </div>
        <footer class="dialog-footer">
          <button class="button secondary" type="button" data-backup-action="close">返回</button>
          <button class="button primary" type="button" data-backup-action="retry-preview">重试预演</button>
        </footer>`
      focusDialogTarget('[data-backup-action="retry-preview"]')
      return
    }

    if (state.dialogMode === 'preview-ready') {
      elements.dialog.innerHTML = `${dialogHeader('恢复预演', formattedTime(snapshot.createdAt))}
        <div class="dialog-body">
          <p>已验证清单、数据库摘要、完整性和外键。</p>
          ${countSummary(snapshot)}
          ${manifestDetails(snapshot)}
          <p class="backup-space-requirement">预计需要空间 ${formatBytes(snapshot.bytes * 2 + 1_048_576)}。</p>
          <p class="banner" data-tone="warning" role="note">恢复副本须完成清除、撤销和业务差量对账后才能切换。</p>
        </div>
        <footer class="dialog-footer">
          <button class="button secondary" type="button" data-backup-action="close">取消</button>
          <button class="button primary" type="button" data-backup-action="continue-restore">继续隔离恢复</button>
        </footer>`
      focusDialogTarget('[data-backup-action="continue-restore"]')
      return
    }

    if (state.dialogMode === 'restore-confirm') {
      elements.dialog.innerHTML = `${dialogHeader('确认生成隔离副本', '目标目录在本机数据目录之外。')}
        <form id="backup-restore-form" novalidate>
          <div class="dialog-body">
            <div class="backup-path-summary"><span>恢复目标</span><code>${escapeHtml(path)}</code></div>
            <p>副本将独立于当前实例和备份目录。已有文件不会被覆盖。</p>
            <ul class="backup-isolation-effects">
              <li>撤销副本中的旧登录会话</li>
              <li>停用已启用的渠道连接</li>
              <li>取消待发投递，在途投递标记为结果未知</li>
              <li>隔离状态持续到完成 P5-09 核对</li>
            </ul>
            ${passwordField()}
            <div class="backup-dialog-feedback" id="backup-dialog-feedback" aria-live="polite"></div>
          </div>
          ${formFooter('取消', '生成隔离副本', 'restore')}
        </form>`
      focusDialogTarget('#backup-password')
      return
    }

    if (state.dialogMode === 'restore-running') {
      elements.dialog.innerHTML = `${dialogHeader('正在生成隔离副本', path)}
        <div class="dialog-body" aria-busy="true"><p class="banner" data-tone="info" role="status">正在复制、升级和校验数据库。</p></div>`
      return
    }

    if (state.dialogMode === 'restore-error') {
      elements.dialog.innerHTML = `${dialogHeader('隔离副本未生成', '原始快照和当前工作目录保持不变。')}
        <div class="dialog-body">
          <p class="banner" data-tone="danger" role="alert">隔离副本未生成。目标磁盘空间不足或路径不可用，检查后可重试。</p>
          <div class="backup-path-summary"><span>恢复目标</span><code>${escapeHtml(path)}</code></div>
        </div>
        <footer class="dialog-footer">
          <button class="button secondary" type="button" data-backup-action="close">返回</button>
          <button class="button primary" type="button" data-backup-action="retry-restore">重试恢复</button>
        </footer>`
      focusDialogTarget('[data-backup-action="retry-restore"]')
      return
    }

    if (state.dialogMode === 'restore-success') {
      elements.dialog.innerHTML = `${dialogHeader('已生成隔离副本', snapshot.id)}
        <div class="dialog-body">
          <p class="backup-path-summary"><span>恢复目录</span><code>${escapeHtml(path)}</code></p>
          <p class="banner" data-tone="warning" role="status">旧会话已撤销，连接已停用，投递状态已隔离。完成 P5-09 对账后再考虑切换。</p>
          ${countSummary(snapshot)}
        </div>
        <footer class="dialog-footer"><button class="button primary" type="button" data-backup-action="close">返回备份列表</button></footer>`
      focusDialogTarget('[data-backup-action="close"]')
    }
  }

  function focusDialogTarget(selector) {
    elements.dialog.querySelector(selector)?.focus({ preventScroll: true })
  }

  function openDialog(mode, invoker = document.activeElement) {
    if (!state.granted || state.busy) return
    if (!elements.dialog.open) state.dialogInvoker = invoker
    state.dialogMode = mode
    renderDialog()
    if (!elements.dialog.open) {
      elements.dialog.showModal()
      if (mode === 'backup-confirm' || mode === 'restore-confirm') focusDialogTarget('#backup-password')
    }
  }

  function closeDialog({ restoreFocus = true } = {}) {
    if (state.busy) return
    state.dialogMode = null
    state.currentSnapshot = null
    state.restorePath = ''
    if (elements.dialog.open) elements.dialog.close()
    else if (restoreFocus) restoreDialogFocus()
  }

  function restoreDialogFocus() {
    const invoker = state.dialogInvoker
    state.dialogInvoker = null
    if (invoker?.isConnected && typeof invoker.focus === 'function') {
      invoker.focus({ preventScroll: true })
    }
  }

  function renderAll() {
    renderSnapshots()
    if (!state.granted) {
      elements.empty.hidden = true
      setFeedback('本机数据管理需要系统级授权。')
    }
  }

  function updateDialogBusy(busy) {
    state.busy = busy
    elements.dialog.setAttribute('aria-busy', String(busy))
    elements.dialog.querySelectorAll('button, input').forEach(control => { control.disabled = busy })
    elements.create.disabled = busy || !state.granted
    elements.snapshots.querySelectorAll('button').forEach(control => { control.disabled = busy || !state.granted })
  }

  function createSnapshot() {
    const createdAt = new Date().toISOString()
    const date = createdAt.slice(0, 10).replaceAll('-', '')
    state.backupSequence += 1
    return {
      id: `snapshot-${date}-${String(state.backupSequence).padStart(2, '0')}`,
      createdAt,
      instanceId: 'instance-demo-731',
      auditThrough: 138 + state.backupSequence,
      appVersion: '0.1.0',
      schemaVersion: 11,
      sha256: `${state.backupSequence.toString(16).padStart(2, '0')}`.repeat(32),
      integrity: 'ok',
      foreignKeys: 'ok',
      bytes: 8_650_752,
      counts: { workspaces: 2, memberships: 4, rawMessages: 18, items: 12 },
      valid: true,
    }
  }

  function passwordError(form) {
    const input = form.querySelector('#backup-password')
    const error = form.querySelector('#backup-password-error')
    if (new FormData(form).get('password') === demoPassword) {
      input.removeAttribute('aria-invalid')
      error.textContent = ''
      return false
    }
    input.setAttribute('aria-invalid', 'true')
    error.textContent = '口令不正确，请重新输入。'
    input.select()
    return true
  }

  function setRunning(mode) {
    state.dialogMode = mode
    updateDialogBusy(true)
    renderDialog()
    const generation = state.generation
    window.setTimeout(() => {
      if (!state.granted || generation !== state.generation) return
      updateDialogBusy(false)
      if (mode === 'backup-running') finishBackup()
      else if (mode === 'preview-running') finishPreview()
      else finishRestore()
    }, operationDelay)
  }

  function finishBackup() {
    if (elements.simulate.value === 'backup-error') {
      state.dialogMode = 'backup-error'
      renderDialog()
      setFeedback('备份未完成，快照列表没有新增记录。', 'danger')
      return
    }
    const snapshot = createSnapshot()
    state.snapshots.unshift(snapshot)
    state.dialogMode = 'backup-success'
    renderSnapshots()
    renderDialog()
    setFeedback(`本机备份已生成，清单 SHA-256 ${snapshot.sha256.slice(0, 16)}…`, 'success')
  }

  function finishPreview() {
    if (elements.simulate.value === 'preview-error') {
      state.dialogMode = 'preview-error'
      renderDialog()
      setFeedback('恢复预演校验失败。请查看原因或重试。', 'danger')
      return
    }
    state.dialogMode = 'preview-ready'
    renderDialog()
    setFeedback(`已完成 ${state.currentSnapshot.id} 的恢复预演。`, 'success')
  }

  function finishRestore() {
    if (elements.simulate.value === 'restore-error') {
      state.dialogMode = 'restore-error'
      renderDialog()
      setFeedback('隔离副本未生成，原始备份保持不变。可以重试。', 'danger')
      return
    }
    state.lastRestore = {
      snapshotId: state.currentSnapshot.id,
      path: recoveryPath(state.currentSnapshot),
      restoredAt: new Date().toISOString(),
      reviewRequired: true,
    }
    state.dialogMode = 'restore-success'
    renderDialog()
    setFeedback(`已生成隔离副本，等待 P5-09 对账。`, 'warning')
  }

  function startPreview(snapshotId, invoker) {
    if (!state.granted || state.busy) return
    const snapshot = state.snapshots.find(entry => entry.id === snapshotId)
    if (!snapshot) return
    state.currentSnapshot = snapshot
    if (!snapshot.valid) {
      openDialog('reason', invoker)
      return
    }
    state.restoreSequence += 1
    state.restorePath = recoveryPath(snapshot)
    openDialog('preview-running', invoker)
    setRunning('preview-running')
  }

  function retryPreview() {
    if (!state.granted || state.busy || !state.currentSnapshot?.valid) return
    elements.simulate.value = 'normal'
    setRunning('preview-running')
  }

  function submitBackup(form) {
    if (!state.granted || state.busy || passwordError(form)) return
    setRunning('backup-running')
  }

  function submitRestore(form) {
    if (!state.granted || state.busy || passwordError(form)) return
    setRunning('restore-running')
  }

  function beginBackup(invoker) {
    if (!state.granted || state.busy) return
    openDialog('backup-confirm', invoker)
  }

  function changeScenario() {
    if (state.busy) return
    if (elements.simulate.value === 'empty') {
      state.snapshots = []
      state.lastRestore = null
      if (elements.dialog.open) closeDialog()
      renderSnapshots()
      setFeedback('当前没有可用快照。可以创建新的本机备份。', 'info')
      return
    }
    if (state.granted && state.snapshots.length === 0) {
      setFeedback('当前没有可用快照。可以创建新的本机备份。', 'info')
    }
  }

  function revokeAccess() {
    state.granted = false
    state.generation += 1
    state.busy = false
    state.snapshots = []
    state.lastRestore = null
    state.currentSnapshot = null
    state.restorePath = ''
    state.dialogMode = null
    elements.dialog.setAttribute('aria-busy', 'false')
    if (elements.dialog.open) elements.dialog.close()
    else restoreDialogFocus()
    elements.snapshots.replaceChildren()
    elements.empty.hidden = true
    elements.create.disabled = true
    setFeedback('本机数据管理授权已撤销。')
  }

  function grantAccess() {
    if (state.granted) return
    state.granted = true
    state.snapshots = elements.simulate.value === 'empty' ? [] : sampleSnapshots()
    state.lastRestore = null
    renderSnapshots()
    setFeedback(state.snapshots.length ? '本机备份状态已更新。' : '当前没有可用快照。可以创建新的本机备份。', 'info')
  }

  function syncMaintenanceAccess() {
    const granted = document.body.dataset.localMaintenance === 'granted'
    if (granted) grantAccess()
    else revokeAccess()
  }

  elements.create.addEventListener('click', () => beginBackup(elements.create))
  elements.snapshots.addEventListener('click', event => {
    const button = event.target.closest('[data-backup-action]')
    if (!button || !elements.snapshots.contains(button)) return
    startPreview(button.dataset.snapshotId, button)
  })
  elements.simulate.addEventListener('change', changeScenario)

  elements.dialog.addEventListener('submit', event => {
    event.preventDefault()
    if (event.target.id === 'backup-confirm-form') submitBackup(event.target)
    if (event.target.id === 'backup-restore-form') submitRestore(event.target)
  })
  elements.dialog.addEventListener('click', event => {
    if (event.target === elements.dialog) closeDialog()
    const action = event.target.closest('[data-backup-action]')?.dataset.backupAction
    if (action === 'close') closeDialog()
    else if (action === 'retry-preview') retryPreview()
    else if (action === 'retry-create') {
      if (!state.granted || state.busy) return
      elements.simulate.value = 'normal'
      setRunning('backup-running')
    }
    else if (action === 'continue-restore') {
      if (state.granted && state.currentSnapshot?.valid && !state.busy) openDialog('restore-confirm')
    } else if (action === 'retry-restore') {
      if (state.granted && state.currentSnapshot?.valid && !state.busy) {
        elements.simulate.value = 'normal'
        setRunning('restore-running')
      }
    }
  })
  elements.dialog.addEventListener('cancel', event => {
    if (state.busy) {
      event.preventDefault()
      return
    }
    state.dialogMode = null
    state.currentSnapshot = null
    state.restorePath = ''
  })
  elements.dialog.addEventListener('close', restoreDialogFocus)
  document.addEventListener('maintenance-state-change', syncMaintenanceAccess)

  if (state.granted) state.snapshots = elements.simulate.value === 'empty' ? [] : sampleSnapshots()
  renderAll()
})()
