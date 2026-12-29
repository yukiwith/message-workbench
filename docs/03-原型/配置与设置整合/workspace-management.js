(() => {
  'use strict'

  const demoPassword = 'p508-demo'

  function clone(value) {
    if (typeof structuredClone === 'function') return structuredClone(value)
    return JSON.parse(JSON.stringify(value))
  }

  function createWorkspaceId() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
    const template = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'
    return template.replace(/[xy]/gu, character => {
      const random = Math.floor(Math.random() * 16)
      return (character === 'x' ? random : (random & 0x3) | 0x8).toString(16)
    })
  }

  function createWorkspaceManagement() {
    function mount({ state, model, selectWorkspace, openDialog, closeDialog, flash, h, icon }) {
      if (!state || !model || typeof selectWorkspace !== 'function' || typeof openDialog !== 'function'
          || typeof closeDialog !== 'function' || typeof flash !== 'function' || typeof h !== 'function'
          || typeof icon !== 'function') {
        throw new TypeError('P3WorkspaceManagement.mount 缺少必需的原型适配器。')
      }

      const elements = {
        menu: document.getElementById('draft-workspace-menu'),
        summary: document.querySelector('#draft-workspace-menu > summary'),
        mark: document.getElementById('draft-workspace-mark'),
        current: document.getElementById('draft-current-workspace'),
        options: document.getElementById('draft-workspace-options'),
        actions: document.getElementById('draft-workspace-actions'),
        dialog: document.getElementById('dialog'),
      }

      if (Object.values(elements).some(element => !element)) {
        throw new Error('工作区管理原型缺少页面容器。')
      }

      let managedDialogOpen = false

      function accessibleWorkspaces() {
        return state.workspaces.filter(workspace => Array.isArray(workspace.members)
          && workspace.members.includes(state.actorId))
      }

      function canManageWorkspaces() {
        return state.actorId === '林宁' && state.role === 'admin'
      }

      function setMenuOpen(open, focusSummary = false) {
        elements.menu.open = open
        if (focusSummary) elements.summary.focus({ preventScroll: true })
      }

      function restorePickerFocus() {
        window.requestAnimationFrame(() => {
          if (elements.summary.isConnected) elements.summary.focus({ preventScroll: true })
        })
      }

      function showManagedDialog(details) {
        managedDialogOpen = true
        openDialog(details)
      }

      function closeManagedDialog() {
        if (!elements.dialog.open) {
          managedDialogOpen = false
          restorePickerFocus()
          return
        }
        closeDialog()
      }

      function renderOption(workspace) {
        const current = workspace.id === state.workspaceId
        return `<li class="draft-workspace-option">
          <button class="draft-workspace-option-button" type="button" data-draft-workspace-action="select"
            data-workspace-id="${h(workspace.id)}"${current ? ' aria-current="true"' : ''}>
            <span class="draft-workspace-option-mark" aria-hidden="true">${current ? icon('check') : icon('right')}</span>
            <span class="draft-workspace-option-name">${h(workspace.name)}</span>
            ${current ? '<span class="draft-workspace-current">当前</span>' : ''}
          </button>
        </li>`
      }

      function render() {
        const available = accessibleWorkspaces()
        const current = available.find(workspace => workspace.id === state.workspaceId) ?? null
        elements.mark.textContent = current ? [...current.name][0] : ''
        elements.current.textContent = current?.name ?? '选择工作区'
        elements.options.innerHTML = available.length
          ? available.map(renderOption).join('')
          : '<li class="draft-workspace-empty">暂无可访问的工作区。</li>'

        if (canManageWorkspaces()) {
          elements.actions.innerHTML = `<button class="button secondary draft-workspace-create" type="button"
              data-draft-workspace-action="create">${icon('plus')}新建工作区</button>
            ${available.length ? `<button class="button secondary draft-workspace-manage" type="button"
              data-draft-workspace-action="manage">${icon('gear')}管理工作区</button>` : ''}`
        } else {
          elements.actions.innerHTML = available.length
            ? '<p class="draft-workspace-access-note">当前账号可切换已加入的工作区。</p>'
            : '<p class="draft-workspace-access-note">当前账号暂无可访问的工作区。</p>'
        }
      }

      function zoneOptions() {
        const zones = model.TIME_ZONES && typeof model.TIME_ZONES === 'object' ? model.TIME_ZONES : {}
        return Object.entries(zones).map(([zone, label]) => `<option value="${h(zone)}"${zone === 'Asia/Shanghai' ? ' selected' : ''}>
          ${h(label)} · ${h(zone)}
        </option>`).join('')
      }

      function fieldError(form, name, message) {
        const control = form.elements.namedItem(name)
        const error = form.querySelector(`[data-workspace-error="${name}"]`)
        if (!control || !error) return
        control.setAttribute('aria-invalid', 'true')
        error.textContent = message
      }

      function clearFieldError(form, name) {
        const control = form.elements.namedItem(name)
        const error = form.querySelector(`[data-workspace-error="${name}"]`)
        if (!control || !error) return
        control.removeAttribute('aria-invalid')
        error.textContent = ''
      }

      function openCreateDialog() {
        if (!canManageWorkspaces()) return
        setMenuOpen(false)
        const body = `<form id="draft-workspace-create-form" class="draft-workspace-form" novalidate>
          <label class="field" for="draft-workspace-name">工作区名称
            <input class="input" id="draft-workspace-name" name="name" type="text" maxlength="40" required
              autocomplete="off" aria-describedby="draft-workspace-name-help draft-workspace-name-error" data-autofocus>
            <small id="draft-workspace-name-help">请输入 1 至 40 个字符。</small>
            <span class="draft-workspace-field-error" id="draft-workspace-name-error" data-workspace-error="name" aria-live="polite"></span>
          </label>
          <label class="field" for="draft-workspace-time-zone">工作区时区
            <select class="input" id="draft-workspace-time-zone" name="timeZone"
              aria-describedby="draft-workspace-time-zone-help">${zoneOptions()}</select>
            <small id="draft-workspace-time-zone-help">时区用于显示工作区事项和日历时间。</small>
            <span class="draft-workspace-field-error" id="draft-workspace-time-zone-error" data-workspace-error="timeZone" aria-live="polite"></span>
          </label>
        </form>`
        showManagedDialog({
          title: '新建工作区',
          description: '创建后会将当前登录账号设为该工作区管理员。',
          body,
          footer: `<button class="button secondary" type="button" data-draft-workspace-action="close">取消</button>
            <button class="button primary" type="submit" form="draft-workspace-create-form"
              data-draft-workspace-action="submit-create">创建工作区</button>`,
        })
      }

      function openManageDialog() {
        if (!canManageWorkspaces()) return
        setMenuOpen(false)
        const available = accessibleWorkspaces()
        const rows = available.map(workspace => {
          const current = workspace.id === state.workspaceId
          return `<li class="draft-workspace-manage-row">
            <div class="draft-workspace-manage-info">
              <strong>${h(workspace.name)}</strong>
              <span>${h(workspace.timeZone)} · ${h(workspace.members.length)} 位成员</span>
            </div>
            ${current ? '<span class="draft-workspace-current">当前工作区</span>' : ''}
            <button class="button danger secondary draft-workspace-delete" type="button"
              data-draft-workspace-action="delete" data-workspace-id="${h(workspace.id)}"
              aria-label="删除工作区 ${h(workspace.name)}">删除</button>
          </li>`
        }).join('')
        showManagedDialog({
          title: '管理工作区',
          description: '只列出当前账号已加入的工作区。',
          body: available.length
            ? `<ul class="draft-workspace-manage-list">${rows}</ul>`
            : '<p class="draft-workspace-empty">暂无可管理的工作区。</p>',
          footer: '<button class="button primary" type="button" data-draft-workspace-action="close">完成</button>',
        })
      }

      function openDeleteDialog(workspaceId) {
        if (!canManageWorkspaces()) return
        const workspace = accessibleWorkspaces().find(entry => entry.id === workspaceId)
        if (!workspace) return
        const body = `<div class="draft-workspace-delete-copy">
          <p class="banner" data-tone="danger" role="alert">确认后会删除「${h(workspace.name)}」及其成员关系、连接配置、原文和事项。</p>
          <p class="draft-workspace-demo-note">历史备份按留存期限管理。恢复时需核对本次删除记录。</p>
          <form id="draft-workspace-delete-form" class="draft-workspace-form" novalidate data-workspace-id="${h(workspace.id)}">
            <label class="field" for="draft-workspace-confirm-name">输入工作区全名以继续
              <input class="input" id="draft-workspace-confirm-name" name="confirmName" type="text"
                autocomplete="off" aria-describedby="draft-workspace-confirm-name-help draft-workspace-confirm-name-error"
                data-autofocus>
              <small id="draft-workspace-confirm-name-help">填写 ${h(workspace.name)}</small>
              <span class="draft-workspace-field-error" id="draft-workspace-confirm-name-error" data-workspace-error="confirmName" aria-live="polite"></span>
            </label>
            <label class="field" for="draft-workspace-delete-password">再次输入工作台登录口令
              <input class="input" id="draft-workspace-delete-password" name="password" type="password"
                autocomplete="current-password" aria-describedby="draft-workspace-delete-password-help draft-workspace-password-error">
              <small id="draft-workspace-delete-password-help">原型演示口令 ${demoPassword}</small>
              <span class="draft-workspace-field-error" id="draft-workspace-password-error" data-workspace-error="password" aria-live="polite"></span>
            </label>
          </form>
        </div>`
        showManagedDialog({
          title: '删除工作区',
          description: workspace.name,
          body,
          footer: `<button class="button secondary" type="button" data-draft-workspace-action="close">取消</button>
            <button class="button danger" type="submit" form="draft-workspace-delete-form"
              data-draft-workspace-action="submit-delete">删除工作区</button>`,
        })
      }

      function addWorkspace(form) {
        if (!canManageWorkspaces()) return
        const values = new FormData(form)
        const name = String(values.get('name') ?? '').trim()
        const timeZone = String(values.get('timeZone') ?? '')
        let firstInvalid = null

        clearFieldError(form, 'name')
        clearFieldError(form, 'timeZone')
        if (name.length < 1 || name.length > 40) {
          fieldError(form, 'name', '工作区名称须为 1 至 40 个字符。')
          firstInvalid = form.elements.namedItem('name')
        }
        const zones = model.TIME_ZONES && typeof model.TIME_ZONES === 'object' ? model.TIME_ZONES : {}
        let validTimeZone = false
        try {
          validTimeZone = Object.hasOwn(zones, timeZone)
            && Boolean(new Intl.DateTimeFormat('zh-CN', { timeZone }).format(new Date()))
        } catch {
          validTimeZone = false
        }
        if (!validTimeZone) {
          fieldError(form, 'timeZone', '请选择有效的 IANA 时区。')
          firstInvalid ??= form.elements.namedItem('timeZone')
        }
        if (firstInvalid) {
          firstInvalid.focus({ preventScroll: true })
          return
        }

        const emptyTemplate = model.create().workspaces.find(workspace => workspace.id === 'empty')
        if (!emptyTemplate) {
          flash('无法创建工作区。请重新打开原型后重试。', 'danger')
          return
        }
        const workspace = clone(emptyTemplate)
        workspace.id = createWorkspaceId()
        workspace.name = name
        workspace.timeZone = timeZone
        workspace.members = [state.actorId]
        workspace.records = []
        workspace.incidents = []
        state.workspaces.push(workspace)

        try {
          if (selectWorkspace(workspace.id) === false) {
            state.workspaces = state.workspaces.filter(entry => entry.id !== workspace.id)
            flash('工作区未能打开，请重试。', 'danger')
            render()
            return
          }
        } catch {
          state.workspaces = state.workspaces.filter(entry => entry.id !== workspace.id)
          flash('工作区未能打开，请重试。', 'danger')
          render()
          return
        }

        closeManagedDialog()
        render()
        flash(`已创建并切换到「${name}」。`, 'success')
      }

      function removeWorkspace(form) {
        if (!canManageWorkspaces()) return
        const workspaceId = form.dataset.workspaceId
        const workspace = accessibleWorkspaces().find(entry => entry.id === workspaceId)
        if (!workspace) {
          flash('工作区已不可用，请刷新列表后重试。', 'danger')
          closeManagedDialog()
          return
        }

        const values = new FormData(form)
        const confirmName = String(values.get('confirmName') ?? '')
        const password = String(values.get('password') ?? '')
        clearFieldError(form, 'confirmName')
        clearFieldError(form, 'password')
        let firstInvalid = null
        if (confirmName !== workspace.name) {
          fieldError(form, 'confirmName', '输入的名称与工作区全名不一致。')
          firstInvalid = form.elements.namedItem('confirmName')
        }
        if (password !== demoPassword) {
          fieldError(form, 'password', '演示口令不正确，请重新输入。')
          firstInvalid ??= form.elements.namedItem('password')
        }
        if (firstInvalid) {
          firstInvalid.focus({ preventScroll: true })
          return
        }

        const priorWorkspace = state.workspaceId
        const priorIndex = state.workspaces.findIndex(entry => entry.id === workspace.id)
        state.workspaces.splice(priorIndex, 1)
        const remaining = accessibleWorkspaces()
        const nextWorkspaceId = priorWorkspace === workspace.id
          ? remaining[0]?.id ?? ''
          : remaining.some(entry => entry.id === priorWorkspace) ? priorWorkspace : remaining[0]?.id ?? ''

        try {
          if (selectWorkspace(nextWorkspaceId) === false) {
            state.workspaces.splice(Math.max(0, priorIndex), 0, workspace)
            flash('工作区未删除。请重新打开后重试。', 'danger')
            render()
            return
          }
        } catch {
          state.workspaces.splice(Math.max(0, priorIndex), 0, workspace)
          flash('工作区未删除。请重新打开后重试。', 'danger')
          render()
          return
        }

        closeManagedDialog()
        render()
        flash(`已删除「${workspace.name}」。`, 'success')
      }

      elements.menu.addEventListener('click', event => {
        const button = event.target.closest('[data-draft-workspace-action]')
        if (!button || !elements.menu.contains(button)) return
        const workspaceId = button.dataset.workspaceId
        const action = button.dataset.draftWorkspaceAction
        if (action === 'select') {
          const workspace = accessibleWorkspaces().find(entry => entry.id === workspaceId)
          if (!workspace) return
          setMenuOpen(false)
          if (selectWorkspace(workspace.id) !== false) {
            render()
            flash(`已切换到「${workspace.name}」。`, 'info')
          }
          elements.summary.focus({ preventScroll: true })
        } else if (action === 'create') openCreateDialog()
        else if (action === 'manage') openManageDialog()
      })

      elements.dialog.addEventListener('click', event => {
        const button = event.target.closest('[data-draft-workspace-action]')
        if (!button || !elements.dialog.contains(button)) return
        const action = button.dataset.draftWorkspaceAction
        if (action === 'close') closeManagedDialog()
        else if (action === 'delete') openDeleteDialog(button.dataset.workspaceId)
        else if (action === 'manage-select') {
          const workspace = accessibleWorkspaces().find(entry => entry.id === button.dataset.workspaceId)
          if (!workspace) return
          closeManagedDialog()
          selectWorkspace(workspace.id)
          render()
          flash(`已切换到「${workspace.name}」。`, 'info')
        }
      })

      elements.dialog.addEventListener('submit', event => {
        const form = event.target
        if (!(form instanceof HTMLFormElement)) return
        if (form.id !== 'draft-workspace-create-form' && form.id !== 'draft-workspace-delete-form') return
        event.preventDefault()
        if (form.id === 'draft-workspace-create-form') addWorkspace(form)
        else removeWorkspace(form)
      })
      elements.dialog.addEventListener('input', event => {
        const form = event.target.form
        if (form?.id !== 'draft-workspace-create-form' && form?.id !== 'draft-workspace-delete-form') return
        if (event.target.name) clearFieldError(form, event.target.name)
      })
      elements.dialog.addEventListener('change', event => {
        const form = event.target.form
        if (form?.id === 'draft-workspace-create-form' && event.target.name === 'timeZone') {
          clearFieldError(form, 'timeZone')
        }
      })

      elements.dialog.addEventListener('close', () => {
        if (!managedDialogOpen) return
        managedDialogOpen = false
        restorePickerFocus()
      })

      document.addEventListener('pointerdown', event => {
        if (elements.menu.open && !elements.menu.contains(event.target)) setMenuOpen(false)
      })
      document.addEventListener('click', event => {
        const button = event.target.closest('[data-draft-workspace-action]')
        if (!button || elements.menu.contains(button) || elements.dialog.contains(button)) return
        if (button.dataset.draftWorkspaceAction === 'create') openCreateDialog()
      })
      document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || elements.dialog.open || !elements.menu.open) return
        event.preventDefault()
        setMenuOpen(false, true)
      })
      document.addEventListener('maintenance-state-change', render)

      render()
      return { render }
    }

    return { mount }
  }

  window.P3WorkspaceManagement = createWorkspaceManagement()
})()
