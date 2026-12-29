(() => {
  const channelProfiles = {
    wecom: {
      name: '企业微信智能机器人',
      description: '支持企业微信单聊，以及获准群内由成员主动 @ 的文本提交和会话查询。',
      scope: '单聊与授权群内 @',
    },
    wechat: {
      name: '个人微信 ClawBot',
      description: '仅支持个人私聊中的主动提交与同一授权私聊查询。',
      scope: '个人私聊',
    },
  }

  const statusCopy = {
    connected: { label: '可用', tone: 'green' },
    partial: { label: '部分能力', tone: 'amber' },
    expired: { label: '授权过期', tone: 'red' },
    disabled: { label: '已停用', tone: 'gray' },
    revoked: { label: '授权已撤销', tone: 'gray' },
    unbound: { label: '未绑定', tone: 'gray' },
  }

  const sessionDefaults = [
    { id: 'wecom-dm', channel: 'wecom', type: 'direct', name: '企业微信单聊' },
    { id: 'wecom-group', channel: 'wecom', type: 'group', name: '企业微信群聊' },
    { id: 'wechat-dm', channel: 'wechat', type: 'direct', name: '个人微信私聊' },
  ]

  function escaped(ctx, value) {
    return ctx.h(value == null ? '' : String(value))
  }

  function workspaceFor(ctx) {
    return ctx.model.workspace(ctx.state) || {}
  }

  function channelEntries(ctx) {
    const workspace = workspaceFor(ctx)
    const existing = Array.isArray(workspace.connections) ? workspace.connections : []

    return Object.keys(channelProfiles).map(id => {
      const found = existing.find(connection => connection.id === id)
      return {
        ...channelProfiles[id],
        ...(found || {}),
        id,
        name: found?.name || channelProfiles[id].name,
        status: found?.status || 'unbound',
        sessions: Array.isArray(found?.sessions) ? found.sessions : [],
      }
    })
  }

  function sessionEntries(ctx) {
    const channels = channelEntries(ctx)
    const actual = channels.flatMap(channel =>
      channel.sessions.map(session => ({ ...session, channel: channel.id, configured: true })),
    )

    const known = sessionDefaults.map(defaultSession => {
      const session = actual.find(entry => entry.id === defaultSession.id)
      const channel = channels.find(entry => entry.id === defaultSession.channel)
      return {
        ...defaultSession,
        ...(session || {}),
        channel: defaultSession.channel,
        configured: Boolean(session),
        channelStatus: channel?.status || 'unbound',
      }
    })

    const extras = actual.filter(session =>
      !sessionDefaults.some(defaultSession => defaultSession.id === session.id),
    )

    return [...known, ...extras]
  }

  function chip(text, tone = 'gray') {
    return `<span class="chip" data-tone="${tone}">${text}</span>`
  }

  function sessionTypeLabel(type) {
    if (type === 'group') return '群聊'
    if (type === 'direct') return '单聊'
    return '会话'
  }

  function sessionCapability(session, channelStatus, ability) {
    if (!['connected', 'partial'].includes(channelStatus)) return false
    if (ability === 'query' && channelStatus === 'partial') return false
    return Boolean(session[ability === 'intake' ? 'allowIntake' : 'allowQuery'])
  }

  function connectionOverview(ctx) {
    return channelEntries(ctx).map(channel => ({
      id: channel.id,
      name: channel.name,
      scope: channel.scope,
      status: channel.status,
      label: statusCopy[channel.status]?.label || '状态未知',
      tone: statusCopy[channel.status]?.tone || 'gray',
      sessionCount: channel.sessions.length,
      intake: channel.sessions.filter(session => sessionCapability(session, channel.status, 'intake')).length,
      query: channel.sessions.filter(session => sessionCapability(session, channel.status, 'query')).length,
    }))
  }

  function isDisclosureOpen(ctx, viewName, id) {
    const view = viewName === 'channels' ? ctx.view.channels : ctx.view.simulator
    return Boolean(view?.openDisclosures?.[id])
  }

  let disclosureListenerInstalled = false

  function installDisclosureListener(ctx) {
    if (disclosureListenerInstalled) return
    disclosureListenerInstalled = true
    document.addEventListener('toggle', event => {
      const details = event.target
      if (!(details instanceof HTMLDetailsElement)) return
      const id = details.dataset.uiDisclosure
      if (!id) return
      const view = details.dataset.uiView === 'simulator'
        ? (ctx.view.simulator ||= {})
        : (ctx.view.channels ||= {})
      view.openDisclosures ||= {}
      view.openDisclosures[id] = details.open
    }, true)
  }

  function focusAfterRender(selector, { preventScroll = true } = {}) {
    document.querySelector(selector)?.focus({ preventScroll })
  }

  function renderAndFocus(ctx, selector, { preserveScroll = true, preventScroll = true } = {}) {
    const scrollTop = preserveScroll ? window.scrollY : 0
    ctx.render()
    if (preserveScroll && window.scrollY !== scrollTop) window.scrollTo({ top: scrollTop, behavior: 'instant' })
    focusAfterRender(selector, { preventScroll })
  }

  function sessionRow(ctx, channel, session) {
    const canQuery = sessionCapability(session, channel.status, 'query')
    const canReceive = sessionCapability(session, channel.status, 'intake')
    const flags = [
      chip(canReceive ? '可收件' : '未开放收件', canReceive ? 'green' : 'gray'),
      chip(canQuery ? '可查询' : '未开放查询', canQuery ? 'green' : 'gray'),
    ].join('')
    const stateNote = channel.status === 'unbound' ? '尚未绑定'
      : channel.status === 'revoked' ? '授权已撤销'
        : channel.status === 'expired' ? '授权已过期'
          : channel.status === 'disabled' ? '连接已停用' : ''
    const trialMode = canQuery ? 'query' : canReceive ? 'receive' : ''

    return `
      <div class="channel-session-row">
        <div class="channel-session-name">
          <div class="channel-session-copy">
            <strong>${escaped(ctx, session.name || session.id)}</strong>
            <span class="muted small">${sessionTypeLabel(session.type)}${stateNote ? ` · ${stateNote}` : ''}</span>
          </div>
          <div class="channel-session-flags">${flags}</div>
        </div>
        ${trialMode ? `<button class="button quiet compact channel-session-trial" type="button" data-action="channel-try-session" data-channel="${escaped(ctx, channel.id)}" data-session="${escaped(ctx, session.id)}" data-mode="${trialMode}" aria-label="${ctx.groupedSettings ? '试用会话 ' : '试用'}${escaped(ctx, session.name || session.id)}">试用会话</button>` : ''}
      </div>
    `
  }

  function channelActions(ctx, channel, canManage) {
    if (!canManage) return ''

    const id = escaped(ctx, channel.id)
    const status = channel.status
    if (['unbound', 'revoked', 'expired'].includes(status)) {
      return `<button class="button primary" type="button" data-action="channel-bind" data-channel="${id}">${status === 'expired' || status === 'revoked' ? '重新授权 · 模拟' : '绑定渠道 · 模拟'}</button>`
    }
    if (status === 'partial') {
      return `<button class="button primary" type="button" data-action="channel-enable" data-channel="${id}">恢复查询 · 模拟</button>`
    }
    if (status === 'disabled') {
      return `<button class="button primary" type="button" data-action="channel-enable" data-channel="${id}">启用连接</button>`
    }
    return ''
  }

  function channelManagement(ctx, channel, canManage) {
    if (!canManage || ['unbound', 'revoked'].includes(channel.status)) return ''

    const id = escaped(ctx, channel.id)
    const status = channel.status
    const managementActions = []
    if (['disabled', 'partial'].includes(status)) {
      managementActions.push(`<button class="button secondary compact" type="button" data-action="channel-enable" data-channel="${id}">${status === 'partial' ? '恢复查询' : '启用连接'}</button>`)
    }
    if (['connected', 'partial'].includes(status)) {
      managementActions.push(`<button class="button secondary compact" type="button" data-action="channel-disable" data-channel="${id}">停用连接</button>`)
    }
    if (!['unbound', 'revoked'].includes(status)) {
      managementActions.push(`<button class="button danger compact" type="button" data-action="channel-revoke" data-channel="${id}">撤回鉴权</button>`)
    }

    const testActions = []
    if (['connected', 'partial', 'disabled'].includes(status)) {
      testActions.push(`<button class="button quiet compact" type="button" data-action="channel-demo-expire" data-channel="${id}">模拟授权过期</button>`)
    }
    if (['connected', 'disabled', 'expired'].includes(status)) {
      testActions.push(`<button class="button quiet compact" type="button" data-action="channel-demo-partial" data-channel="${id}">模拟查询不可用</button>`)
    }
    const tests = testActions.length
      ? `<div class="channel-demo-controls"><span class="muted small">离线状态测试</span>${testActions.join('')}</div>`
      : ''
    const moreMarkup = managementActions.length || tests
      ? `<details class="channel-current-menu" data-ui-disclosure="channel-actions-${id}" data-ui-view="channels"${isDisclosureOpen(ctx, 'channels', `channel-actions-${channel.id}`) ? ' open' : ''}>
          <summary class="button quiet compact">管理</summary>
          <div class="channel-current-menu-body panel">
            ${managementActions.length ? `<div class="channel-management-actions">${managementActions.join('')}</div>` : ''}
            ${tests}
          </div>
        </details>`
      : ''

    return moreMarkup
  }

  function connectionHistory(workspace, channelId) {
    return (Array.isArray(workspace.incidents) ? workspace.incidents : [])
      .filter(incident => incident?.channel === channelId && incident?.kind === 'connection'
        && incident?.event === 'revoked')
  }

  function connectionCard(ctx, channel, canManage) {
    const status = statusCopy[channel.status] || { label: '状态未知', tone: 'gray' }
    const workspace = workspaceFor(ctx)
    const currentConnection = !['unbound', 'revoked'].includes(channel.status)
    const canReceive = channel.sessions.some(session => sessionCapability(session, channel.status, 'intake'))
    const canQuery = channel.sessions.some(session => sessionCapability(session, channel.status, 'query'))
    const history = connectionHistory(workspace, channel.id)
    const currentMarkup = currentConnection
      ? `<div class="channel-current-row">
          <div class="channel-current-copy">
            <strong>${escaped(ctx, channel.name)}</strong>
            <span class="muted small">当前连接</span>
            <div class="channel-session-flags">
              ${chip(status.label, status.tone)}
              ${chip(canReceive ? '可收件' : '未开放收件', canReceive ? 'green' : 'gray')}
              ${chip(canQuery ? '可查询' : '未开放查询', canQuery ? 'green' : 'gray')}
            </div>
          </div>
          ${channelManagement(ctx, channel, canManage)}
        </div>`
      : `<div class="channel-current-empty"><strong>当前没有已登记连接</strong><span>${channel.status === 'revoked' ? '最近的授权已撤回。历史记录保留在接入记录。' : '登记后由本机 Gateway 核验授权。'}</span></div>`
    const sessions = channel.sessions.length
      ? channel.sessions.map(session => sessionRow(ctx, channel, session)).join('')
      : `<p class="channel-no-sessions muted small">当前没有已授权会话。绑定后会在此显示会话范围和能力。</p>`
    const statusNote = {
      unbound: '尚未绑定，不会接收新消息或提供会话查询。',
      revoked: '授权已撤销，需要重新授权后才能恢复服务。',
      expired: '授权已过期，需要重新授权。',
      disabled: '连接已停用，重新启用后才会接收消息和查询。',
      partial: '当前可收件，查询暂不可用。',
    }[channel.status]
    const showPresets = ['unbound', 'revoked'].includes(channel.status) && channel.sessions.length > 0
    const trialSessionId = channel.sessions[0]?.id || sessionDefaults.find(session => session.channel === channel.id)?.id || ''

    return `
      <article class="panel channel-card" data-channel="${escaped(ctx, channel.id)}">
        <div class="channel-card-heading">
          <div class="channel-card-title">
            <span class="channel-card-icon" aria-hidden="true">${ctx.icon('chat')}</span>
            <div>
              <h2 tabindex="-1">${escaped(ctx, channel.name)}</h2>
              <p class="muted">${escaped(ctx, channel.description)}</p>
            </div>
            ${chip(status.label, status.tone)}
          </div>
        </div>

        ${statusNote ? `<p class="channel-status-note" data-status="${escaped(ctx, channel.status)}">${escaped(ctx, statusNote)}</p>` : ''}

        <section class="channel-current-section" aria-label="${escaped(ctx, channel.name)}的当前连接">
          <h3>本机连接</h3>
          ${currentMarkup}
          <button class="channel-history-link" type="button" data-action="channel-show-history" data-channel="${escaped(ctx, channel.id)}">查看授权历史（${history.length} 条）</button>
          <details class="channel-active-connections"><summary>其他活动连接（0 条）</summary><p>当前没有其他活动授权；已撤回授权保留在接入记录。</p></details>
        </section>

        <div class="channel-sessions">
          <div class="section-head channel-section-head">
            <div>
              <h3>授权会话</h3>
              ${showPresets ? '<p class="muted small">绑定后启用预设会话。</p>' : ''}
            </div>
          </div>
          <div class="channel-session-list">${sessions}</div>
        </div>

        <div class="channel-actions">
          ${channelActions(ctx, channel, canManage)}
          <button class="button secondary" type="button" data-action="channel-try-connection" data-channel="${escaped(ctx, channel.id)}" data-session="${escaped(ctx, trialSessionId)}">试用会话</button>
        </div>
      </article>
    `
  }

  function capabilityCard(ctx, id) {
    const profile = channelProfiles[id]
    if (id === 'wecom') {
      return `
        <article class="channel-scope-card">
          <div class="channel-scope-heading">
            <h3>${escaped(ctx, profile.name)}</h3>
            ${chip('单聊 + 授权群', 'blue')}
          </div>
          <p>单聊可按已授权成员范围查询。群聊仅接收成员主动 @ 的文本，群内只展示明确允许在该群查看的事项。</p>
        </article>
      `
    }

    return `
      <article class="channel-scope-card">
        <div class="channel-scope-heading">
          <h3>${escaped(ctx, profile.name)}</h3>
          ${chip('仅私聊', 'blue')}
        </div>
        <p>用户主动在私聊提交文本，并在同一授权私聊查询。个人微信群和被动全量采集不属于此原型范围。</p>
      </article>
    `
  }

  function incidentList(ctx, view, workspace) {
    const incidents = Array.isArray(workspace.incidents) ? workspace.incidents : []
    const selectedChannel = ['wecom', 'wechat'].includes(view.incidentChannel) ? view.incidentChannel : ''
    const history = selectedChannel
      ? incidents.filter(incident => incident?.channel === selectedChannel && incident?.kind === 'connection'
        && incident?.event === 'revoked')
      : incidents
    const limit = Number.isInteger(view.incidentLimit) ? view.incidentLimit : 4
    const visible = history.slice(0, limit)
    const rows = visible.map(incident => `
      <article class="channel-incident-row">
        <div class="channel-incident-main">
          <strong>${escaped(ctx, incident.type || '接入记录')}</strong>
          <p>${escaped(ctx, incident.message || '没有更多说明。')}</p>
          ${incident.kind === 'connection' && incident.event === 'revoked' ? chip('已留存', 'blue') : ''}
          ${incident.externalId ? `<span class="muted small">消息标识 ${escaped(ctx, incident.externalId)}</span>` : ''}
        </div>
        <time class="muted small">${escaped(ctx, incident.at ? ctx.formatDate(incident.at) : '时间未知')}</time>
      </article>
    `).join('')
    const title = selectedChannel ? `${channelProfiles[selectedChannel].name}授权历史` : '接入记录'

    return `
      <section class="panel channel-incidents">
        <div class="section-head">
          <div>
            <h2>${escaped(ctx, title)}</h2>
            <p class="muted small">${selectedChannel ? '按渠道保留撤回鉴权记录，可继续回查。' : '撤回鉴权记录和工作区接入异常均保留在这里。'}</p>
          </div>
          ${chip(String(history.length), history.length ? 'blue' : 'gray')}
        </div>
        ${selectedChannel ? '<button class="button quiet compact channel-history-back" type="button" data-action="channel-history-all">查看全部接入记录</button>' : ''}
        ${visible.length
          ? `<div class="channel-incident-list">${rows}</div>`
          : `<div class="empty">${selectedChannel ? '当前渠道没有授权历史。' : '当前工作区没有接入记录。'}</div>`}
        ${history.length > visible.length
          ? `<button class="button quiet" type="button" data-action="channel-more-incidents">查看更多记录</button>`
          : ''}
      </section>
    `
  }

  function pendingDisclosureCount(ctx, workspace) {
    const connection = channelEntries(ctx).find(channel => channel.id === 'wecom')
    const group = connection?.sessions.find(session => session.id === 'wecom-group' && session.type === 'group')
    if (connection?.status !== 'connected' || !group?.allowQuery) return 0
    return (workspace.records || []).filter(record => ctx.model.canManageRecord(ctx.state, record)
      && record.kind !== 'review'
      && !record.pendingRevision
      && !record.groupDisclosures.some(item => item.sessionId === group.id
        && item.contentVersion === record.contentVersion)).length
  }

  function renderConnections(ctx) {
    ctx.view.channels ||= {}
    const view = ctx.view.channels
    installDisclosureListener(ctx)
    const workspace = workspaceFor(ctx)
    const canManage = ctx.model.canManage(ctx.state)
    const channels = channelEntries(ctx)
    const sectionNames = ['connections', 'disclosures', 'incidents']
    if (!sectionNames.includes(view.section)) view.section = 'connections'
    const disclosureCount = pendingDisclosureCount(ctx, workspace)
    const incidentCount = (workspace.incidents || []).length
    const sectionContent = view.section === 'disclosures'
      ? groupDisclosurePanel(ctx, workspace)
      : view.section === 'incidents'
        ? incidentList(ctx, view, workspace)
        : `<div class="channel-grid">${channels.map(channel => connectionCard(ctx, channel, canManage)).join('')}</div>
          <details class="panel channel-scope-disclosure" data-ui-disclosure="channel-scope" data-ui-view="channels"${isDisclosureOpen(ctx, 'channels', 'channel-scope') ? ' open' : ''}>
            <summary>授权范围与网页入口</summary>
            <div class="channel-scope-content">
              <div class="section-head">
                <div><h2>会话可见范围</h2><p class="muted small">网页和会话读取同一工作区状态，回复范围由服务端权限决定。</p></div>
                ${chip(escaped(ctx, workspace.name || '当前工作区'), 'blue')}
              </div>
              <div class="channel-scope-grid">${capabilityCard(ctx, 'wecom')}${capabilityCard(ctx, 'wechat')}</div>
              <div class="channel-web-entry">
                <strong>网页粘贴</strong>
                <p class="muted">在当前已登录工作区提交授权文本。没有原消息时间时，相对日期需要用户复核。</p>
                <button class="button secondary" type="button" data-action="channel-open-inbox">前往网页收件箱</button>
              </div>
            </div>
          </details>`

    return `
      <div class="channels-page">
        <header class="page-heading">
          <div>
            <span class="prototype-draft-label"><span aria-hidden="true">●</span>离线演示 · 合成连接状态</span>
            <h1>渠道连接</h1>
            <p>查看授权状态，并按会话验证收件和查询能力。每个渠道只显示当前连接；历史授权见「接入记录」。</p>
          </div>
          <button class="button primary" type="button" data-action="channel-open-simulator">打开会话试用</button>
        </header>
        ${canManage ? '' : `
          <div class="banner" data-tone="warning">
            当前成员可以查看连接状态。绑定、启停和撤销操作需要工作区管理员权限。
          </div>
        `}

        <nav class="channel-section-nav" aria-label="连接管理视图">
          <button class="channel-section-button" type="button" data-action="channels-section" data-section="connections" aria-pressed="${view.section === 'connections'}">连接</button>
          <button class="channel-section-button" type="button" data-action="channels-section" data-section="disclosures" aria-pressed="${view.section === 'disclosures'}"${disclosureCount ? ` aria-label="群摘要审批，${disclosureCount} 项待处理"` : ''}>群摘要审批${disclosureCount ? `<span class="channel-section-count">${disclosureCount}</span>` : ''}</button>
          <button class="channel-section-button" type="button" data-action="channels-section" data-section="incidents" aria-pressed="${view.section === 'incidents'}"${incidentCount ? ` aria-label="接入记录，${incidentCount} 条"` : ''}>接入记录${incidentCount ? `<span class="channel-section-count">${incidentCount}</span>` : ''}</button>
        </nav>

        <div class="channel-section-content">${sectionContent}</div>
      </div>
    `
  }

  function groupDisclosurePanel(ctx, workspace) {
    const connection = channelEntries(ctx).find(channel => channel.id === 'wecom')
    const group = connection?.sessions.find(session => session.id === 'wecom-group' && session.type === 'group')
    const groupName = group?.name || '企业微信群聊'
    const canApprove = connection?.status === 'connected' && Boolean(group?.allowQuery)
    const records = (workspace.records || []).filter(record => ctx.model.canManageRecord(ctx.state, record)
      && record.kind !== 'review' && !record.pendingRevision)
    const reviewableRecords = canApprove ? records : records.filter(record =>
      record.groupDisclosures.some(item => item.sessionId === 'wecom-group'),
    )
    const rows = reviewableRecords.map(record => {
      const approval = record.groupDisclosures.find(item => item.sessionId === 'wecom-group'
        && item.contentVersion === record.contentVersion)
      const oldApproval = record.groupDisclosures.some(item => item.sessionId === 'wecom-group'
        && item.contentVersion !== record.contentVersion)
      const existingApproval = record.groupDisclosures.find(item => item.sessionId === 'wecom-group')
      const hasApproval = Boolean(existingApproval)
      const stateLabel = approval ? chip('当前版本已审批', 'green')
        : oldApproval ? chip('旧版本审批已失效', 'amber') : chip('未审批', 'gray')
      return `<form class="panel stack" data-form="group-disclosure" data-id="${escaped(ctx, record.id)}">
        <div class="section-head"><div><h3>${escaped(ctx, record.title)}</h3><p class="small muted">${escaped(ctx, record.ownerId)} · 内容版本 ${record.contentVersion}</p></div>
          ${stateLabel}</div>
        ${canApprove ? `<label class="field" for="disclosure-${escaped(ctx, record.id)}">本群可见摘要
            <textarea class="input" id="disclosure-${escaped(ctx, record.id)}" name="summary" rows="2" maxlength="200" required>${escaped(ctx, approval?.summary || record.title)}</textarea>
            <small>仅披露此摘要。本操作不改变网页可见范围。</small>
          </label>
          <div class="inline"><button class="button secondary" type="submit">${approval ? '更新本群审批' : '审批本群摘要'}</button>
            ${hasApproval ? `<button class="button quiet" type="button" data-action="channel-disclosure-revoke" data-id="${escaped(ctx, record.id)}" data-session="wecom-group">撤销本群审批</button>` : ''}
          </div>`
          : `<div class="channel-approved-summary"><strong>${oldApproval ? '原审批摘要' : '当前获批摘要'}</strong><p>${escaped(ctx, existingApproval?.summary || '')}</p></div>
            ${hasApproval ? `<button class="button quiet" type="button" data-action="channel-disclosure-revoke" data-id="${escaped(ctx, record.id)}" data-session="wecom-group">撤销本群审批</button>` : ''}`}
      </form>`
    }).join('')
    const blockedReason = !group ? '当前没有配置企业微信群聊会话。'
      : connection?.status !== 'connected' ? `当前企业微信状态为${statusCopy[connection?.status]?.label || '不可用'}，无法新增或更新群摘要审批。`
        : '当前授权群未开放查询，无法新增或更新群摘要审批。'
    return `<section class="panel stack" aria-labelledby="group-disclosure-title">
      <div class="section-head"><div><h2 id="group-disclosure-title">群内披露审批</h2>
        <p class="small muted">接收消息后单独审核要披露的摘要。审批只对当前群和当前内容版本有效。</p></div>
        ${chip(groupName, group ? 'blue' : 'gray')}</div>
      <p class="banner" data-tone="info">群内仅回复获批摘要。发起查询的成员须具备该事项的查看权限。</p>
      ${canApprove ? '' : `<div class="banner" data-tone="warning">${escaped(ctx, blockedReason)} <button class="button secondary compact" type="button" data-action="channels-section" data-section="connections">查看连接状态</button></div>`}
      ${rows || '<div class="empty">当前身份没有可审批的已确认事项。</div>'}
    </section>`
  }

  function samplesFor(ctx) {
    return Array.isArray(ctx.model.SAMPLES) ? ctx.model.SAMPLES : []
  }

  function sampleById(ctx, id) {
    return samplesFor(ctx).find(sample => sample.id === id)
  }

  function defaultSimulatorContext(ctx) {
    const channels = channelEntries(ctx)
    const activeSessions = channels.flatMap(channel => channel.sessions.map(session => ({
      ...session,
      channel: channel.id,
      channelStatus: channel.status,
      configured: true,
    })))
    const preferredGroup = activeSessions.find(session => session.id === 'wecom-group'
      && sessionCapability(session, session.channelStatus, 'query'))
    const querySession = activeSessions.find(session => sessionCapability(session, session.channelStatus, 'query'))
    const receiveSession = activeSessions.find(session => sessionCapability(session, session.channelStatus, 'intake'))
    const session = preferredGroup || querySession || receiveSession
      || sessionEntries(ctx).find(entry => entry.id === 'wecom-group')
      || sessionEntries(ctx)[0]
    const channel = session?.channel || 'wecom'
    const sample = samplesFor(ctx).find(item => item.channel === channel) || sampleById(ctx, 'release')

    return {
      channel,
      sessionId: session?.id || 'wecom-group',
      sample,
      mode: sessionCapability(session || {}, session?.channelStatus || 'unbound', 'query') ? 'query'
        : sessionCapability(session || {}, session?.channelStatus || 'unbound', 'intake') ? 'receive' : 'query',
      mentioned: session?.type === 'group',
    }
  }

  function simulatorView(ctx) {
    ctx.view.simulator ||= {}
    const view = ctx.view.simulator

    if (!view.initialized) {
      const defaults = defaultSimulatorContext(ctx)
      const sample = defaults.sample
      view.initialized = true
      view.channel = defaults.channel
      view.sessionId = defaults.sessionId
      view.sampleId = sample?.id || ''
      view.text = sample?.text || ''
      view.externalId = sample ? `sim-${sample.id}` : 'sim-manual'
      view.sentAt = sample?.sentAt || ctx.model.DEMO_NOW || new Date().toISOString()
      view.mentioned = defaults.mentioned
      view.requesterId = ctx.state.actorId
      view.simulateFailure = false
      view.attachmentUnavailable = false
      view.outsideWorkspace = false
      view.queryCommand = 'today'
      view.mode = defaults.mode
      view.receipt = null
      view.queryResult = null
    }
    if (!['receive', 'query'].includes(view.mode)) view.mode = 'query'
    if (!workspaceFor(ctx).members?.includes(view.requesterId)) view.requesterId = ctx.state.actorId

    return view
  }

  function selectorOption(ctx, session, selectedId) {
    const unavailable = !session.configured
      ? ' · 演示会话'
      : !['connected', 'partial'].includes(session.channelStatus)
        ? ` · ${statusCopy[session.channelStatus]?.label || '不可用'}，可用于验证拒绝结果`
        : ''
    return `
      <option value="${escaped(ctx, session.id)}"${session.id === selectedId ? ' selected' : ''}>
        ${escaped(ctx, session.name || session.id)}${unavailable}
      </option>
    `
  }

  function selectedSession(ctx, view) {
    return sessionEntries(ctx).find(session => session.id === view.sessionId)
  }

  function sampleButtons(ctx, view) {
    const samples = samplesFor(ctx)
    if (!samples.length) return `<p class="muted small">当前没有可用的离线样例。</p>`

    return samples.map(sample => `
      <button class="button quiet sim-sample-button" type="button"
        data-action="sim-sample" data-sample="${escaped(ctx, sample.id)}"
        aria-pressed="${sample.id === view.sampleId ? 'true' : 'false'}">
        ${escaped(ctx, sample.label || sample.id)}
      </button>
    `).join('')
  }

  function statusTone(status) {
    if (status === 'saved' || status === 'ok') return 'success'
    if (status === 'duplicate') return 'info'
    if (status === 'conflict' || status === 'denied' || status === 'inactive') return 'danger'
    return 'warning'
  }

  function receiptStatusLabel(status) {
    const labels = {
      saved: '收件成功',
      duplicate: '重复投递',
      conflict: '消息标识冲突',
      denied: '权限拒绝',
      inactive: '连接不可用',
      invalid: '请求无效',
    }
    return labels[status] || '模拟回执'
  }

  function needsGroupMention(ctx, view, ability) {
    if (view.outsideWorkspace || view.channel !== 'wecom' || view.sessionId !== 'wecom-group' || view.mentioned) return false
    const channel = channelEntries(ctx).find(entry => entry.id === 'wecom')
    const session = channel?.sessions.find(entry => entry.id === 'wecom-group' && entry.type === 'group')
    return Boolean(channel && session && sessionCapability(session, channel.status, ability))
  }

  function renderReceipt(ctx, view) {
    const receipt = view.receipt
    if (!receipt) {
      return `<div class="empty">选择样例或输入文本后提交。收件回执会显示在这里。</div>`
    }

    const fallback = {
      saved: '文本已写入当前工作区。',
      duplicate: '同一消息标识已处理，原文不会重复入箱。',
      conflict: '同一消息标识对应的内容不同，请核对原文。',
      denied: '当前会话或工作区没有提交权限。',
      invalid: '检查文本、会话和消息标识后重试。',
    }[receipt.status] || '已生成模拟回执。'
    const minimalReceipt = view.sessionId === 'wecom-group'
      || view.outsideWorkspace
      || ['denied', 'conflict'].includes(receipt.status)
    const safeGroupMessages = {
      saved: '文本已写入当前工作区。群内回执不显示事项标题。',
      duplicate: '该消息标识已处理，未重复写入。',
      conflict: '同一消息标识对应的内容不同。请检查原文。',
      denied: '当前会话或工作区无权提交。',
    }
    const missingGroupMention = receipt.status === 'denied' && needsGroupMention(ctx, view, 'intake')
    const safeMessage = minimalReceipt
      ? missingGroupMention ? '勾选“成员主动 @ 机器人”后再提交。'
        : safeGroupMessages[receipt.status] || '已生成本地回执。'
      : receipt.message || fallback
    const title = minimalReceipt ? '' : receipt.record?.title || receipt.record?.result?.title || ''

    return `
      <div class="banner" data-tone="${statusTone(receipt.status)}" role="status" aria-live="polite">
        <strong>${receiptStatusLabel(receipt.status)}</strong>
        <p>${escaped(ctx, safeMessage)}</p>
        ${title ? `<p class="small">事项草案 ${escaped(ctx, title)}</p>` : ''}
      </div>
      <div class="inline sim-receipt-actions">
        <button class="button secondary" type="button" data-action="sim-open-inbox">查看工作台收件箱</button>
        ${view.sessionId === 'wecom-group' && ['saved', 'duplicate'].includes(receipt.status) ? '<button class="button secondary" type="button" data-action="sim-open-channels" data-section="disclosures">前往群摘要审批</button>' : ''}
        <span class="muted small">重复提交保留相同消息标识，可核对去重结果。</span>
      </div>
    `
  }

  function dateLabel(ctx, value) {
    if (!value) return '时间待确认'
    try {
      return ctx.formatDate(value)
    } catch {
      return '时间待确认'
    }
  }

  function queryKindLabel(kind) {
    const labels = {
      todo: '待办',
      notification: '通知',
      schedule: '日程',
      unprocessed: '待复核',
    }
    return labels[kind] || '事项'
  }

  function queryItem(ctx, item) {
    if (item.summaryOnly) return `<article class="sim-query-item"><div class="sim-query-item-copy">
      <strong>${escaped(ctx, item.title || '未命名事项')}</strong><span class="muted small">群内获批摘要</span></div></article>`
    const date = item.startAt
      ? `${dateLabel(ctx, item.startAt)}${item.endAt ? ` – ${dateLabel(ctx, item.endAt)}` : ''}`
      : dateLabel(ctx, item.dueAt)

    return `
      <article class="sim-query-item">
        <div class="sim-query-item-copy">
          <strong>${escaped(ctx, item.title || '未命名事项')}</strong>
          <span class="muted small">${queryKindLabel(item.kind)}</span>
        </div>
        <div class="sim-query-item-meta">
          <span class="muted small">${escaped(ctx, date)}</span>
          ${item.done ? chip('已完成', 'gray') : ''}
        </div>
      </article>
    `
  }

  function renderQueryResult(ctx, view) {
    const result = view.queryResult
    if (!result) return `<div class="empty">选择“今天待办”或“后续日程”执行查询。</div>`

    if (result.status !== 'ok') {
      const messages = {
        denied: '当前会话没有权限查看该范围。可前往网页工作台查看你有权访问的内容。',
        inactive: '此连接当前已停用或授权不可用。请先检查渠道状态。',
        invalid: '查询条件暂不可用，请检查会话与查询范围后重试。',
      }
      const message = result.status === 'denied' && needsGroupMention(ctx, view, 'query')
        ? '勾选“成员主动 @ 机器人”后再查询。'
        : messages[result.status] || '当前查询未完成。'
      return `
        <div class="banner" data-tone="${statusTone(result.status)}" role="status" aria-live="polite">
          <strong>${receiptStatusLabel(result.status)}</strong>
          <p>${message}</p>
        </div>
        <button class="button secondary" type="button" data-action="sim-open-inbox">打开网页工作台</button>
      `
    }

    const items = Array.isArray(result.items) ? result.items : []
    return `
      <div class="sim-query-summary" role="status" aria-live="polite">
        ${chip('查询完成', 'green')}
        <span class="muted small">返回 ${items.length} 条事项</span>
      </div>
      ${items.length
        ? `<div class="sim-query-list">${items.map(item => queryItem(ctx, item)).join('')}</div>`
        : `<div class="empty">当前查询范围内没有匹配事项。</div>`}
      <button class="button secondary" type="button" data-action="sim-open-inbox">打开网页工作台</button>
    `
  }

  function receiveModePanel(ctx, view) {
    return `
      <section class="panel sim-mode-panel sim-send-panel" aria-labelledby="sim-receive-title">
        <div class="section-head">
          <div><h2 id="sim-receive-title">模拟收件</h2><p class="muted small">提交一条合成文本，检查入箱回执与后续复核。</p></div>
        </div>
        <div class="sim-samples">
          <span class="muted small">快速填入</span>
          <div class="sim-sample-list">${sampleButtons(ctx, view)}</div>
        </div>

        <form data-form="sim-send" class="sim-send-form">
          <input type="hidden" name="sampleId" value="${escaped(ctx, view.sampleId)}">
          <input type="hidden" name="sentAt" value="${escaped(ctx, view.sentAt)}">
          <div class="field">
            <label for="sim-text">消息原文</label>
            <textarea id="sim-text" class="input sim-textarea" data-change="sim-draft-text" name="text" rows="5"
              required maxlength="6000" placeholder="粘贴一条获得授权的文本">${escaped(ctx, view.text)}</textarea>
          </div>
          <details class="sim-advanced" data-ui-disclosure="sim-receive-advanced" data-ui-view="simulator"${isDisclosureOpen(ctx, 'simulator', 'sim-receive-advanced') ? ' open' : ''}>
            <summary>高级收件测试</summary>
            <div class="sim-advanced-body">
              <div class="field">
                <label for="sim-external-id">模拟消息标识</label>
                <input id="sim-external-id" class="input" data-change="sim-external-id" name="externalId" maxlength="120"
                  value="${escaped(ctx, view.externalId)}" autocomplete="off">
                <span class="muted small">保留标识并重复提交可验证去重。更改文本后复用标识可验证冲突。</span>
              </div>
              <div class="sim-check-list">
                <label class="sim-check">
                  <input type="checkbox" data-change="sim-failure" name="simulateFailure" value="true"${view.simulateFailure ? ' checked' : ''}>
                  <span>模拟整理失败，保留原文待复核</span>
                </label>
                <label class="sim-check">
                  <input type="checkbox" data-change="sim-attachment" name="attachmentUnavailable" value="true"${view.attachmentUnavailable ? ' checked' : ''}>
                  <span>模拟附件不可用</span>
                </label>
              </div>
              <button class="button secondary" type="button" data-action="sim-conflict">编辑文本并复用标识</button>
            </div>
          </details>
          <div class="inline sim-form-actions">
            <button class="button primary" type="submit">提交模拟消息</button>
            <button class="button quiet" type="button" data-action="sim-clear">清空草稿</button>
          </div>
        </form>

        <div class="sim-receipt sim-result">
          <h3 id="sim-receipt-title" tabindex="-1">收件回执</h3>
          ${renderReceipt(ctx, view)}
        </div>
      </section>
    `
  }

  function queryModePanel(ctx, view) {
    return `
      <section class="panel sim-mode-panel sim-query-panel" aria-labelledby="sim-query-title">
        <div class="section-head">
          <div><h2 id="sim-query-title">模拟查询</h2><p class="muted small">按当前成员和会话权限查看今天待办或后续日程。</p></div>
          ${view.sessionId === 'wecom-group' ? chip('仅返回本群获批摘要', 'blue') : ''}
        </div>
        <form data-form="sim-query" class="sim-query-form">
          <div class="field">
            <label for="sim-query-command">查询内容</label>
            <select class="input" id="sim-query-command" data-change="sim-query-command" name="command">
              <option value="today"${view.queryCommand === 'today' ? ' selected' : ''}>今天待办</option>
              <option value="upcoming"${view.queryCommand === 'upcoming' ? ' selected' : ''}>后续日程</option>
              <option value="unknown"${view.queryCommand === 'unknown' ? ' selected' : ''}>模拟未知指令</option>
            </select>
          </div>
          <button class="button primary" type="submit">执行模拟查询</button>
        </form>
        <div class="sim-query-result sim-result">
          <h3 id="sim-query-result-title" tabindex="-1">查询结果</h3>
          ${renderQueryResult(ctx, view)}
        </div>
        <p class="muted small sim-query-safety">群聊仅返回获批摘要，私聊只返回当前成员有权查看的事项。</p>
      </section>
    `
  }

  function renderSimulator(ctx) {
    const view = simulatorView(ctx)
    installDisclosureListener(ctx)
    const workspace = workspaceFor(ctx)
    const channels = channelEntries(ctx)
    const sessions = sessionEntries(ctx).filter(session => session.channel === view.channel)
    const selected = selectedSession(ctx, view)
    const channel = channels.find(entry => entry.id === view.channel) || channels[0]
    const channelStatus = statusCopy[channel?.status] || { label: '状态未知', tone: 'gray' }
    const canReceive = selected ? sessionCapability(selected, channel.status, 'intake') : false
    const canQuery = selected ? sessionCapability(selected, channel.status, 'query') : false
    const modeContent = view.mode === 'receive' ? receiveModePanel(ctx, view) : queryModePanel(ctx, view)
    const groupSession = selected?.type === 'group' && selected.channel === 'wecom'
    const capabilityNote = !['connected', 'partial'].includes(channel.status)
      ? `当前连接${channelStatus.label}，可执行测试以查看拒绝回执。`
      : channel.status === 'partial'
        ? '当前连接可收件，查询不可用。可分别测试两种结果。'
        : !canQuery && !canReceive ? '当前会话未开放收件和查询，可执行测试以查看权限拒绝。'
          : ''

    return `
      <div class="simulator-page">
        <header class="page-heading">
          <div>
            <h1>会话查询与模拟</h1>
            <p>选择授权会话，再切换收件或查询测试。</p>
          </div>
          <button class="button secondary" type="button" data-action="sim-open-channels">渠道连接</button>
        </header>

        <div class="banner channel-offline-note" data-tone="info">离线模拟 · 使用合成消息与本地回执。</div>

        <section class="panel sim-context" aria-labelledby="sim-context-title">
          <div class="section-head"><h2 id="sim-context-title">当前会话</h2></div>
          <div class="sim-context-grid">
            <div class="field">
              <label for="sim-channel">渠道</label>
              <select class="input" id="sim-channel" data-change="sim-channel" aria-label="选择模拟渠道">
                ${channels.map(entry => `<option value="${escaped(ctx, entry.id)}"${entry.id === view.channel ? ' selected' : ''}>${escaped(ctx, entry.name)}</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label for="sim-session">授权会话</label>
              <select class="input" id="sim-session" data-change="sim-session" aria-label="选择授权会话">
                ${sessions.map(session => selectorOption(ctx, session, view.sessionId)).join('')}
              </select>
            </div>
            <div class="field">
              <label for="sim-requester">模拟当前成员</label>
              <select class="input" id="sim-requester" data-change="sim-requester" aria-label="选择模拟会话成员">
                ${(workspace.members || []).map(member => `<option value="${escaped(ctx, member)}"${member === view.requesterId ? ' selected' : ''}>${escaped(ctx, member)}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="sim-context-status">
            ${chip(channelStatus.label, channelStatus.tone)}
            ${selected?.configured ? chip(sessionTypeLabel(selected.type), 'blue') : chip('演示会话', 'gray')}
            ${chip(canReceive ? '可收件' : '未开放收件', canReceive ? 'green' : 'gray')}
            ${chip(canQuery ? '可查询' : '未开放查询', canQuery ? 'green' : 'gray')}
            <span class="muted small">${escaped(ctx, workspace.name || '当前工作区')}</span>
          </div>
          ${capabilityNote ? `<p class="sim-capability-note" role="status">${escaped(ctx, capabilityNote)}</p>` : ''}
          ${groupSession ? `<label class="sim-check sim-mentioned-check">
            <input type="checkbox" data-change="sim-mentioned" name="mentioned" value="true"${view.mentioned ? ' checked' : ''}>
            <span>成员主动 @ 机器人。收件和查询均需满足此条件。</span>
          </label>` : ''}
          <details class="sim-advanced sim-workspace-advanced" data-ui-disclosure="sim-workspace-advanced" data-ui-view="simulator"${isDisclosureOpen(ctx, 'simulator', 'sim-workspace-advanced') ? ' open' : ''}>
            <summary>权限范围测试</summary>
            <div class="sim-advanced-body">
              <label class="sim-check">
                <input type="checkbox" data-change="sim-workspace-scope"${view.outsideWorkspace ? ' checked' : ''}>
                <span>模拟其他工作区上下文，验证跨工作区请求被拒绝</span>
              </label>
            </div>
          </details>
        </section>

        <div class="sim-mode-switch" role="group" aria-label="模拟类型">
          <button class="button" type="button" data-action="sim-mode" data-mode="query" aria-pressed="${view.mode === 'query'}">模拟查询</button>
          <button class="button" type="button" data-action="sim-mode" data-mode="receive" aria-pressed="${view.mode === 'receive'}">模拟收件</button>
        </div>

        <div class="sim-mode-content">${modeContent}</div>
      </div>
    `
  }

  function flashAndRender(ctx, result, successText, focusSelector = '.channel-section-button[aria-pressed="true"]') {
    const tone = result.status === 'saved' ? 'success' : 'danger'
    ctx.flash(result.message || successText || '操作未完成。', tone)
    if (result.status === 'saved') ctx.save()
    renderAndFocus(ctx, focusSelector)
  }
  function setConnection(ctx, channelId, actionName) {
    if (!channelProfiles[channelId]) return false
    let result = ctx.model.setConnection(ctx.state, channelId, actionName)
    if (result.status === 'saved' && actionName === 'enable') {
      result = { ...result, message: '离线模拟启用成功，连接已显示「可用、可收件、可查询」。' }
    } else if (result.status === 'saved' && actionName === 'revoke') {
      result = { ...result, message: '离线模拟撤回完成，当前连接已移出，记录已保留在接入记录。' }
    }
    if (result.status === 'saved' && ctx.view.simulator) {
      ctx.view.simulator.receipt = null
      ctx.view.simulator.queryResult = null
    }
    flashAndRender(ctx, result, '渠道状态已更新。', `.channel-card[data-channel="${channelId}"] .channel-card-title h2`)
    return true
  }

  function openEnableDialog(ctx, channelId) {
    const channel = channelEntries(ctx).find(entry => entry.id === channelId)
    if (!channel) return false
    const checks = [false, false, false]
    const checkNames = ['Gateway 在线', '收件会话已授权', '发送者映射已核验']
    const checkRows = checkNames.map((name, index) => `
      <div class="channel-enable-check-row" data-check-row="${index}" data-ready="${Boolean(checks[index])}">
        <strong>${name}</strong><span class="muted small">${checks[index] ? '✓ 已核验' : '○ 未核验'}</span>
      </div>
    `).join('')
    const ready = false

    ctx.openDialog({
      title: `启用${channel.name}`,
      description: '启用前要核验 Gateway 在线、收件会话授权和发送者映射。',
      body: `<div class="stack">
        <p>本次演示只更新本地合成状态，不会调用真实网关或渠道。</p>
        <div class="channel-enable-check-list" aria-label="启用前置条件">${checkRows}</div>
        <button class="button quiet channel-enable-preview" type="button" data-action="channel-enable-simulate-ready" data-channel="${escaped(ctx, channelId)}" aria-pressed="${ready}">${ready ? '前置条件已模拟核验' : '模拟前置条件已核验'}</button>
      </div>`,
      footer: `<button class="button secondary" type="button" data-action="channel-enable-cancel">取消</button>
        <button class="button primary" type="button" data-action="channel-enable-confirm" data-channel="${escaped(ctx, channelId)}">确认启用</button>`,
    })
    document.getElementById('dialog').dataset.channelEnableReady = 'false'
    return true
  }

  function simulateEnableReadiness(ctx, channelId) {
    if (!channelProfiles[channelId]) return false
    const dialog = document.getElementById('dialog')
    dialog.dataset.channelEnableReady = 'true'
    dialog.querySelectorAll('[data-check-row]').forEach(row => {
      row.dataset.ready = 'true'
      row.querySelector('span').textContent = '✓ 已核验'
    })
    const preview = dialog.querySelector('[data-action="channel-enable-simulate-ready"]')
    if (preview) {
      preview.setAttribute('aria-pressed', 'true')
      preview.textContent = '前置条件已模拟核验'
      preview.focus()
    }
    return true
  }

  function confirmEnable(ctx, channelId) {
    const ready = document.getElementById('dialog').dataset.channelEnableReady === 'true'
    if (!ready) {
      ctx.closeDialog()
      ctx.flash('启用未完成：请先核验 Gateway 在线、收件会话和发送者映射。', 'danger')
      return true
    }
    ctx.closeDialog()
    return setConnection(ctx, channelId, 'enable')
  }
  function openBindDialog(ctx, channelId) {
    const channel = channelEntries(ctx).find(entry => entry.id === channelId)
    if (!channel) return false

    const workflow = channelId === 'wecom'
      ? '先由企业管理员在授权组织配置机器人，并确认允许的成员、单聊和群范围。'
      : '由账号持有人完成个人微信私聊授权，并确认仅在该授权私聊中提交与查询。'
    const authorizedSessions = channelId === 'wecom'
      ? '企业微信单聊、获准群内 @'
      : '个人微信私聊'

    ctx.openDialog({
      title: '绑定渠道 · 模拟',
      description: '此流程只更新本地原型状态，不会连接平台或收集凭据。',
      body: '<div class="stack">' +
        '<p><strong>' + escaped(ctx, channel.name) + '</strong></p>' +
        '<p>' + workflow + '</p>' +
        '<p class="muted">授权范围：' + authorizedSessions + '</p>' +
        '<p class="muted">平台侧的授权或扫码需在官方客户端完成。本原型不展示二维码，也不请求密钥、密码或验证码。</p>' +
        '</div>',
      footer: '<button class="button secondary" type="button" data-action="channel-bind-cancel">取消</button>' +
        '<button class="button primary" type="button" data-action="channel-bind-confirm" data-channel="' +
        escaped(ctx, channelId) + '">确认模拟授权</button>',
    })
    return true
  }

  function confirmRevoke(ctx, channelId) {
    const channel = channelEntries(ctx).find(entry => entry.id === channelId)
    if (!channel) return false

    ctx.openDialog({
      title: `撤回${channel.name}鉴权`,
      description: '撤回后，该连接会从当前连接区移出。',
      body: '<div class="stack"><p class="muted">撤回记录会保留在「接入记录」中，可继续回查。</p>' +
        '<p>确认后，本页只更新离线合成状态，不调用 Gateway 或真实渠道。</p></div>',
      footer: '<button class="button secondary" type="button" data-action="channel-revoke-cancel">取消</button>' +
        '<button class="button danger" type="button" data-action="channel-revoke-confirm" data-channel="' +
        escaped(ctx, channelId) + '">确认撤回鉴权</button>',
    })
    return true
  }
  function fillSample(ctx, id) {
    const view = simulatorView(ctx)
    const sample = sampleById(ctx, id)
    if (!sample) {
      ctx.flash('没有找到这个离线样例。', 'danger')
      return true
    }

    view.sampleId = sample.id
    view.text = sample.text || ''
    view.externalId = `sim-${sample.id}`
    view.sentAt = sample.sentAt || ctx.model.DEMO_NOW || new Date().toISOString()
    view.simulateFailure = sample.id === 'failure'
    view.attachmentUnavailable = sample.id === 'attachment'
    view.receipt = null
    view.queryResult = null
    renderAndFocus(ctx, '#sim-text')
    return true
  }

  function selectTrialSession(ctx, channelId, sessionId, { allowUnavailable = false } = {}) {
    const channel = channelEntries(ctx).find(entry => entry.id === channelId)
    const session = (allowUnavailable ? sessionEntries(ctx) : channel?.sessions)?.find(entry =>
      entry.id === sessionId && (!allowUnavailable || entry.channel === channelId),
    )
    if (!channel || !session) return false

    const mode = sessionCapability(session, channel.status, 'query') ? 'query'
      : sessionCapability(session, channel.status, 'intake') ? 'receive' : allowUnavailable ? 'query' : ''
    if (!mode) return false

    const view = simulatorView(ctx)
    const sample = samplesFor(ctx).find(item => item.channel === channel.id)
    view.channel = channel.id
    view.sessionId = session.id
    view.mode = mode
    view.sampleId = sample?.id || ''
    view.text = sample?.text || ''
    view.externalId = sample ? `sim-${sample.id}` : `sim-${channel.id}-${session.id}-manual`
    view.sentAt = sample?.sentAt || ctx.model.DEMO_NOW || new Date().toISOString()
    view.requesterId = ctx.state.actorId
    view.mentioned = session.type === 'group'
    view.outsideWorkspace = false
    view.simulateFailure = false
    view.attachmentUnavailable = false
    view.receipt = null
    view.queryResult = null
    return mode
  }

  function trySession(ctx, channelId, sessionId, { allowUnavailable = false } = {}) {
    const mode = selectTrialSession(ctx, channelId, sessionId, { allowUnavailable })
    if (!mode) return false
    ctx.go('simulator')
    focusAfterRender(mode === 'query' ? '#sim-query-command' : '#sim-text', { preventScroll: false })
    return true
  }

  function runQuery(ctx, command) {
    const view = simulatorView(ctx)
    const workspace = workspaceFor(ctx)

    try {
      view.queryCommand = command
      view.queryResult = ctx.model.query(ctx.state, {
        channel: view.channel,
        sessionId: view.sessionId,
        requesterId: view.requesterId,
        mentioned: view.mentioned,
        workspaceId: view.outsideWorkspace ? `${workspace.id || 'workspace'}-other` : workspace.id,
        command,
      })
      const result = view.queryResult
      ctx.flash(
        result.status === 'ok' ? `查询完成，返回 ${(result.items || []).length} 条事项。`
          : result.status === 'denied' && needsGroupMention(ctx, view, 'query') ? '勾选“成员主动 @ 机器人”后再查询。'
            : result.status === 'denied' ? '当前会话或工作区没有查询权限。'
            : result.message || '查询未完成。',
        result.status === 'ok' ? 'success' : 'danger',
      )
    } catch {
      view.queryResult = { status: 'invalid', items: [] }
      ctx.flash('查询暂时无法完成，请检查会话和范围。', 'danger')
    }

    renderAndFocus(ctx, '#sim-query-result-title', { preventScroll: false })
    return true
  }

  function action(ctx, name, dataset = {}) {
    const channelId = dataset.channel || dataset.id || dataset.connection
    if (name === 'channels-section') {
      const sections = ['connections', 'disclosures', 'incidents']
      if (!sections.includes(dataset.section)) return false
      const view = ctx.view.channels ||= {}
      view.section = dataset.section
      view.incidentChannel = ''
      view.incidentLimit = 4
      renderAndFocus(ctx, `.channel-section-button[data-section="${view.section}"]`)
      return true
    }
    if (name === 'channel-show-history') {
      if (!['wecom', 'wechat'].includes(channelId)) return false
      const view = ctx.view.channels ||= {}
      view.section = 'incidents'
      view.incidentChannel = channelId
      view.incidentLimit = 4
      renderAndFocus(ctx, '.channel-section-button[data-section="incidents"]')
      return true
    }
    if (name === 'channel-history-all') {
      const view = ctx.view.channels ||= {}
      view.section = 'incidents'
      view.incidentChannel = ''
      view.incidentLimit = 4
      renderAndFocus(ctx, '.channel-section-button[data-section="incidents"]')
      return true
    }
    if (name === 'channel-open-simulator') {
      ctx.go('simulator')
      return true
    }
    if (name === 'channel-try-session') return trySession(ctx, channelId, dataset.session)
    if (name === 'channel-try-connection') {
      return trySession(ctx, channelId, dataset.session, { allowUnavailable: true })
    }
    if (name === 'channel-open-inbox' || name === 'sim-open-inbox') {
      ctx.go('inbox')
      return true
    }
    if (name === 'channel-revoke') return confirmRevoke(ctx, channelId)
    if (name === 'channel-revoke-confirm') {
      ctx.closeDialog()
      return setConnection(ctx, channelId, 'revoke')
    }
    if (name === 'channel-revoke-cancel') {
      ctx.closeDialog()
      return true
    }
    if (name === 'channel-bind') return openBindDialog(ctx, channelId)
    if (name === 'channel-bind-confirm') {
      ctx.closeDialog()
      return setConnection(ctx, channelId, 'bind')
    }
    if (name === 'channel-bind-cancel') {
      ctx.closeDialog()
      return true
    }
    if (name === 'channel-enable') return openEnableDialog(ctx, channelId)
    if (name === 'channel-enable-simulate-ready') return simulateEnableReadiness(ctx, channelId)
    if (name === 'channel-enable-confirm') return confirmEnable(ctx, channelId)
    if (name === 'channel-enable-cancel') {
      ctx.closeDialog()
      return true
    }
    if (name === 'channel-disable') return setConnection(ctx, channelId, 'disable')
    if (name === 'channel-demo-expire') return setConnection(ctx, channelId, 'demo-expire')
    if (name === 'channel-demo-partial') return setConnection(ctx, channelId, 'demo-partial')
    if (name === 'channel-more-incidents') {
      const view = ctx.view.channels ||= {}
      view.incidentLimit = (Number.isInteger(view.incidentLimit) ? view.incidentLimit : 4) + 4
      renderAndFocus(ctx, '[data-action="channel-more-incidents"]')
      return true
    }
    if (name === 'channel-disclosure-revoke') {
      const result = ctx.model.revokeGroupDisclosure(ctx.state, dataset.id, dataset.session || 'wecom-group')
      flashAndRender(ctx, result, '群内披露审批已撤销。', '.channel-section-button[data-section="disclosures"]')
      return true
    }
    if (name === 'sim-open-channels') {
      const view = ctx.view.channels ||= {}
      view.section = ['connections', 'disclosures', 'incidents'].includes(dataset.section)
        ? dataset.section
        : 'connections'
      view.incidentChannel = ''
      view.incidentLimit = 4
      ctx.go('channels')
      return true
    }
    if (name === 'sim-sample') return fillSample(ctx, dataset.sample || dataset.id)
    if (name === 'sim-mode') {
      if (!['receive', 'query'].includes(dataset.mode)) return false
      const view = simulatorView(ctx)
      view.mode = dataset.mode
      renderAndFocus(ctx, `[data-action="sim-mode"][data-mode="${view.mode}"]`)
      return true
    }
    if (name === 'sim-clear') {
      const view = simulatorView(ctx)
      view.text = ''
      view.sampleId = ''
      view.externalId = ''
      view.receipt = null
      renderAndFocus(ctx, '#sim-text')
      return true
    }
    if (name === 'sim-conflict') {
      const view = simulatorView(ctx)
      view.text = view.text
        ? view.text + '（标识冲突演示：原文已变化）'
        : '同一消息标识对应的另一段文本，用于演示标识冲突。'
      view.sampleId = ''
      view.receipt = null
      view.queryResult = null
      renderAndFocus(ctx, '#sim-text')
      return true
    }
    if (name === 'sim-query') return runQuery(ctx, dataset.command || 'today')
    return false
  }

  function change(ctx, element) {
    const field = element.dataset.change
    if (!field || !field.startsWith('sim-')) return false

    const view = simulatorView(ctx)

    if (field === 'sim-draft-text') {
      view.text = element.value
      return true
    }
    if (field === 'sim-external-id') {
      view.externalId = element.value
      return true
    }
    if (field === 'sim-channel') {
      view.channel = element.value in channelProfiles ? element.value : 'wecom'
      const options = sessionEntries(ctx).filter(session => session.channel === view.channel)
      if (!options.some(session => session.id === view.sessionId)) {
        view.sessionId = options[0]?.id || ''
      }
      view.mentioned = view.sessionId === 'wecom-group'
      view.receipt = null
      view.queryResult = null
      renderAndFocus(ctx, '#sim-channel')
      return true
    }
    if (field === 'sim-session') {
      view.sessionId = element.value
      view.mentioned = view.sessionId === 'wecom-group'
      view.receipt = null
      view.queryResult = null
      renderAndFocus(ctx, '#sim-session')
      return true
    }
    if (field === 'sim-requester') {
      view.requesterId = element.value
      view.receipt = null
      view.queryResult = null
      renderAndFocus(ctx, '#sim-requester')
      return true
    }
    if (field === 'sim-workspace-scope') {
      view.outsideWorkspace = Boolean(element.checked)
      view.receipt = null
      view.queryResult = null
      renderAndFocus(ctx, '[data-change="sim-workspace-scope"]')
      return true
    }
    if (field === 'sim-mentioned') {
      view.mentioned = Boolean(element.checked)
      view.receipt = null
      view.queryResult = null
      renderAndFocus(ctx, '[data-change="sim-mentioned"]')
      return true
    }
    if (field === 'sim-failure') {
      view.simulateFailure = Boolean(element.checked)
      view.receipt = null
      return true
    }
    if (field === 'sim-attachment') {
      view.attachmentUnavailable = Boolean(element.checked)
      view.receipt = null
      return true
    }
    if (field === 'sim-query-command') {
      view.queryCommand = element.value
      view.queryResult = null
      renderAndFocus(ctx, '#sim-query-command')
      return true
    }

    return false
  }
  function formValue(form, name) {
    const field = form.elements.namedItem(name)
    return field && typeof field.value === 'string' ? field.value : ''
  }

  function formChecked(form, name) {
    const field = form.elements.namedItem(name)
    return Boolean(field?.checked)
  }

  function submit(ctx, form) {
    const kind = form.dataset.form

    if (kind === 'sim-send') {
      const view = simulatorView(ctx)
      const workspace = workspaceFor(ctx)
      const text = formValue(form, 'text')
      const externalId = formValue(form, 'externalId').trim()
      const sampleId = formValue(form, 'sampleId') || view.sampleId
      const sentAt = formValue(form, 'sentAt') || view.sentAt || ctx.model.DEMO_NOW || new Date().toISOString()

      view.text = text
      view.externalId = externalId || `sim-${view.channel}-${view.sessionId}-manual`
      view.sampleId = sampleId
      view.sentAt = sentAt
      view.simulateFailure = formChecked(form, 'simulateFailure')
      view.attachmentUnavailable = formChecked(form, 'attachmentUnavailable')

      try {
        view.receipt = ctx.model.receive(ctx.state, {
          channel: view.channel,
          text,
          externalId: view.externalId,
          sessionId: view.sessionId,
          sender: view.requesterId,
          sentAt,
          mentioned: view.mentioned,
          sampleId: view.sampleId,
          simulateFailure: view.simulateFailure,
          attachmentUnavailable: view.attachmentUnavailable,
          workspaceId: view.outsideWorkspace ? `${workspace.id || 'workspace'}-other` : workspace.id,
        })
        const result = view.receipt
        const minimalReceipt = view.sessionId === 'wecom-group'
          || view.outsideWorkspace
          || ['denied', 'conflict'].includes(result.status)
        const safeMessages = {
          saved: '文本已写入当前工作区。',
          duplicate: '该消息标识已处理，未重复写入。',
          conflict: '同一消息标识对应的内容不同。请检查原文。',
          denied: '当前会话或工作区无权提交。',
        }
        const feedback = minimalReceipt
          ? result.status === 'denied' && needsGroupMention(ctx, view, 'intake') ? '勾选“成员主动 @ 机器人”后再提交。'
            : safeMessages[result.status] || '已生成本地回执。'
          : result.message || receiptStatusLabel(result.status)
        ctx.flash(feedback, ['saved', 'duplicate'].includes(result.status) ? 'success' : 'danger')
        ctx.save()
      } catch {
        view.receipt = { status: 'invalid', message: '提交暂时无法完成，请核对会话、文本和消息标识。' }
        ctx.flash(view.receipt.message, 'danger')
      }

      renderAndFocus(ctx, '#sim-receipt-title', { preventScroll: false })
      return true
    }

    if (kind === 'sim-query') {
      const command = formValue(form, 'command') || 'today'
      return runQuery(ctx, command)
    }

    if (kind === 'group-disclosure') {
      const result = ctx.model.approveGroupDisclosure(ctx.state, form.dataset.id, 'wecom-group', formValue(form, 'summary'))
      flashAndRender(ctx, result, '群内披露审批已更新。')
      return true
    }

    return false
  }

  window.P3Channels = {
    connectionOverview,
    selectTrialSession,
    renderConnections,
    renderSimulator,
    action,
    submit,
    change,
  }
})()












