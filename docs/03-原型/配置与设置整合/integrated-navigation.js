(() => {
  const configTabs = {
    setup: 'local', channels: 'channels', simulator: 'query',
  }
  const page = document.querySelector('#page-content')
  const content = document.querySelector('#integrated-content')
  const configHeader = document.querySelector('#integrated-config-heading')
  const configScope = document.querySelector('#integrated-config-scope')
  const settings = document.querySelector('#integrated-settings')
  const settingsScope = document.querySelector('#integrated-settings-scope')
  const workspacePane = document.querySelector('#integrated-workspace-pane')
  const workspaceEmpty = document.querySelector('#integrated-workspace-empty')
  const systemPane = document.querySelector('#system-settings')
  const maintenance = document.querySelector('#system-maintenance')
  const accessDenied = document.querySelector('#system-access-denied')
  const permissionDemo = document.querySelector('#system-permission-demo')
  const simulationControl = document.querySelector('#backup-simulation-control')
  const workspaceTools = document.querySelector('#integrated-workspace-tools')
  let workspaceMenu

  function readRoute(hash) {
    const [group, tab, entity] = hash.slice(1).split('/')
    if (group === 'settings') return { page: 'workspace', id: tab === 'system' ? 'system' : null }
    if (group !== 'config') return null
    const section = Object.keys(configTabs).find(name => configTabs[name] === tab) ?? 'setup'
    try { return { page: section, id: entity ? decodeURIComponent(entity) : null } }
    catch { return { page: section, id: null } }
  }

  function routeFor(section, id) {
    if (section === 'workspace') return `#settings/${id === 'system' ? 'system' : 'workspace'}`
    if (Object.hasOwn(configTabs, section)) return `#config/${configTabs[section]}${id ? `/${encodeURIComponent(id)}` : ''}`
    return null
  }

  function navPage(section) {
    return Object.hasOwn(configTabs, section) ? 'setup' : section
  }

  function navLabel(section) {
    if (section === 'setup') return '配置'
    if (section === 'workspace') return '设置'
    return null
  }

  function updateSelection(container, selected) {
    for (const button of container.querySelectorAll('[data-draft-tab]')) {
      if (button.dataset.draftTab === selected) button.setAttribute('aria-current', 'page')
      else button.removeAttribute('aria-current')
    }
  }

  function setMaintenancePermission(granted) {
    const permission = granted ? 'granted' : 'denied'
    if (document.body.dataset.localMaintenance === permission) return
    document.body.dataset.localMaintenance = permission
    document.dispatchEvent(new Event('maintenance-state-change'))
  }

  function renderShell(context) {
    const { view, state, model } = context
    const workspace = model.workspace(state)
    const inSettings = view.page === 'workspace'
    const inSystem = inSettings && view.recordId === 'system'
    const inConfig = Object.hasOwn(configTabs, view.page)
    const hasMaintenance = state.actorId === '林宁' && !permissionDemo.checked
    page.classList.toggle('study-main', inSettings)
    document.body.classList.toggle('settings-study', inSettings)
    page.dataset.section = inSettings ? 'settings' : inConfig ? 'config' : 'work'
    if (inSettings || inConfig) page.setAttribute('aria-labelledby', inSettings ? 'integrated-settings-title' : 'integrated-config-title')
    else page.removeAttribute('aria-labelledby')
    content.hidden = inSettings
    settings.hidden = !inSettings
    configHeader.hidden = !inConfig
    configScope.textContent = workspace?.name ?? '暂无工作区'
    updateSelection(configHeader, view.page)
    workspaceMenu.render()
    document.querySelector('.topbar-paste').disabled = !workspace
    document.querySelector('.guide-trigger').disabled = !workspace
    setMaintenancePermission(hasMaintenance)

    if (!inSettings) return false
    document.title = '设置 · 消息工作台原型'
    settingsScope.textContent = inSystem ? '本机工作台 · 全部工作区' : workspace?.name ?? '暂无工作区'
    workspacePane.hidden = inSystem || !workspace
    workspaceEmpty.hidden = inSystem || Boolean(workspace)
    workspaceEmpty.querySelector('[data-draft-workspace-action]').hidden = state.actorId !== '林宁'
    systemPane.hidden = !inSystem
    maintenance.hidden = !hasMaintenance
    accessDenied.hidden = hasMaintenance
    simulationControl.hidden = !inSystem || !hasMaintenance
    workspaceTools.hidden = inSystem || !workspace
    updateSelection(settings, inSystem ? 'system' : 'workspace')
    window.P3IntegratedWorkspaceSettings?.sync({ workspace, actorId: state.actorId })
    return true
  }

  function emptyWorkspace({ state }) {
    const create = state.actorId === '林宁'
      ? '<button class="button primary" type="button" data-draft-workspace-action="create">新建工作区</button>' : ''
    const description = state.actorId === '林宁' ? '新建工作区后可继续配置和处理事项。' : '请联系工作区管理员授予访问权限。'
    return `<section class="integrated-empty panel">
      <h2>暂无可访问的工作区</h2><p>${description}</p>${create}
    </section>`
  }

  function decoratePage({ view }) {
    if (!Object.hasOwn(configTabs, view.page)) return
    const title = content.querySelector('h1')
    if (!title) return
    const sectionTitle = document.createElement('h2')
    for (const attribute of title.attributes) sectionTitle.setAttribute(attribute.name, attribute.value)
    sectionTitle.classList.add('integrated-subtitle')
    sectionTitle.append(...title.childNodes)
    title.replaceWith(sectionTitle)
  }

  function bind(context, selectWorkspace) {
    const { state } = context
    workspaceMenu = window.P3WorkspaceManagement.mount({ ...context, selectWorkspace })
    permissionDemo.addEventListener('change', context.render)
    document.addEventListener('draft-settings-role', ({ detail }) => {
      state.actorId = detail.actorId
      state.role = detail.actorId === '林宁' ? 'admin' : 'member'
      const available = state.workspaces.filter((space) => space.members.includes(state.actorId))
      const active = available.find((space) => space.id === state.workspaceId) ?? available[0]
      selectWorkspace(active?.id ?? '')
    })
    document.addEventListener('draft-settings-timezone', ({ detail }) => {
      const workspace = state.workspaces.find((space) => space.id === detail.workspaceId)
      if (!workspace) return
      workspace.timeZone = detail.timeZone
      context.save()
    })
    document.addEventListener('draft-settings-purge', ({ detail }) => {
      if (state.workspaceId === detail.workspaceId && context.model.clearWorkspace(state).status === 'saved') context.save()
    })
  }

  window.P3IntegratedNavigation = {
    content, readRoute, routeFor, navPage, navLabel, renderShell, emptyWorkspace, decoratePage, bind,
    focusSettings: () => settings.focus({ preventScroll: true }),
  }
})()
