(() => {
  const page = document.querySelector('#page-content')
  const workspaceSettings = document.querySelector('#workspace-settings')
  const systemSettings = document.querySelector('#system-settings')
  const workspaceLink = document.querySelector('#workspace-settings-link')
  const systemLink = document.querySelector('#system-settings-link')
  const backupEntry = document.querySelector('#backup-entry-link')
  const systemContent = document.querySelector('#system-maintenance')
  const noAccess = document.querySelector('#system-access-denied')
  const identity = document.querySelector('#current-identity-name')
  const workspaceRole = document.querySelector('#current-identity-role')
  const systemRole = document.querySelector('#system-identity-role')
  const workspaceOnly = document.querySelectorAll('[data-workspace-only]')
  const permissionDemo = document.querySelector('#system-permission-demo')
  const simulator = document.querySelector('#backup-simulation-control')

  function showCurrentView() {
    const system = location.hash === '#system'
    const canMaintain = identity.textContent.trim() === '林宁' && !permissionDemo.checked
    const permission = canMaintain ? 'granted' : 'denied'
    const permissionChanged = document.body.dataset.localMaintenance !== permission
    document.body.dataset.localMaintenance = permission

    workspaceSettings.hidden = system
    systemSettings.hidden = !system
    systemLink.hidden = !canMaintain
    backupEntry.hidden = !canMaintain
    systemContent.hidden = !canMaintain
    noAccess.hidden = canMaintain
    simulator.hidden = !system || !canMaintain
    systemRole.hidden = !system || !canMaintain
    workspaceRole.hidden = !systemRole.hidden
    workspaceOnly.forEach(element => { element.hidden = system })

    const current = system ? systemLink : workspaceLink
    const other = system ? workspaceLink : systemLink
    other.removeAttribute('aria-current')
    current.setAttribute('aria-current', 'page')
    page.setAttribute('aria-labelledby', system ? 'system-page-title' : 'page-title')
    document.title = `${system ? '系统设置' : '工作区设置'} · 消息工作台`
    if (permissionChanged) document.dispatchEvent(new Event('maintenance-state-change'))
  }

  document.querySelector('.skip-link').addEventListener('click', event => {
    event.preventDefault()
    page.focus()
  })
  window.addEventListener('hashchange', () => {
    showCurrentView()
    window.scrollTo(0, 0)
    page.focus({ preventScroll: true })
  })
  permissionDemo.addEventListener('change', showCurrentView)
  new MutationObserver(showCurrentView).observe(identity, { childList: true })
  showCurrentView()
})()
