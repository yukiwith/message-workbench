(() => {
  'use strict'

  if (new URLSearchParams(window.location.search).get('flow') !== 'wecom-reconnect') return

  const draftChannels = window.P3Channels
  const flowWorkspaceId = 'release'
  const groupRoute = 'registered-groups'
  const timers = new Map()
  const bindingTimers = new Map()

  function currentWorkspace(ctx) {
    return ctx.model.workspace(ctx.state)
  }

  function isFlowWorkspace(ctx) {
    return currentWorkspace(ctx)?.id === flowWorkspaceId
  }

  function demoState(ctx) {
    return ctx.state.wecomReconnectDemo
  }

  function wecomConnection(ctx) {
    return currentWorkspace(ctx)?.connections.find((connection) => connection.id === 'wecom') ?? null
  }

  function demoId(number) {
    return `DEMO-WECOM-${String(number).padStart(3, '0')}`
  }

  function saveAndRender(ctx, message, tone = 'success') {
    const saved = ctx.save()
    ctx.closeDialog()
    ctx.render()
    document.querySelector('.channel-card[data-channel="wecom"] .channel-card-title h2')
      ?.focus({ preventScroll: true })
    ctx.flash(saved ? message : '操作已在本页生效，浏览器本地保存失败。', saved ? tone : 'warning')
  }

  function reportOnline(ctx, recordId, authorizationVersion) {
    const flow = demoState(ctx)
    const connection = wecomConnection(ctx)
    if (!flow || flow.currentRecordId !== recordId || flow.authorizationVersion !== authorizationVersion
        || connection?.status !== 'disabled' || flow.phase !== 'reconnecting') return

    flow.gatewayOnline = true
    flow.gatewayReportedVersion = authorizationVersion
    flow.onlineReportAt = null
    flow.phase = 'disabled_ready'
    ctx.save()
    ctx.render()

    const dialog = document.getElementById('dialog')
    if (dialog?.open && dialog.dataset.reconnectDialog === 'enable') openEnableDialog(ctx)
    ctx.flash('Gateway 已按当前授权版本重新确认在线，可以启用连接。', 'success')
  }

  function scheduleOnlineReport(ctx) {
    const flow = demoState(ctx)
    const connection = wecomConnection(ctx)
    if (!flow?.onlineReportAt || connection?.status !== 'disabled' || flow.phase !== 'reconnecting') return

    const recordId = flow.currentRecordId
    if (timers.has(recordId)) return
    const authorizationVersion = flow.authorizationVersion
    const delay = Math.max(0, flow.onlineReportAt - Date.now())
    const timer = window.setTimeout(() => {
      timers.delete(recordId)
      reportOnline(ctx, recordId, authorizationVersion)
    }, delay)
    timers.set(recordId, timer)
  }

  function connectionNote(connection, flow) {
    if (connection.status === 'binding_pending') {
      const notes = {
        gateway_configuration: '正在核验本机企微配置与新连接范围。',
        awaiting_challenge: '正在核验企微本人私聊。',
        authorization_ready: '核验已通过，可确认授权本人私聊并开启收件、查询和回复。',
      }
      return notes[flow.phase] || notes.gateway_configuration
    }
    if (connection.status === 'disabled' && flow.phase === 'reconnecting') {
      return '连接已停用。等待 Gateway 按当前授权版本重新确认在线。'
    }
    if (connection.status === 'disabled' && flow.gatewayOnline
        && flow.gatewayReportedVersion === flow.authorizationVersion) {
      return '连接已停用。Gateway 已重新确认在线，可以启用连接。'
    }
    return null
  }

  function updateConnectionCard(ctx, markup) {
    const workspace = currentWorkspace(ctx)
    const connection = wecomConnection(ctx)
    const flow = demoState(ctx)
    if (!workspace || !connection || !flow) return markup

    const template = document.createElement('template')
    template.innerHTML = markup
    const card = template.content.querySelector('.channel-card[data-channel="wecom"]')
    if (!card) return markup
    card.querySelector('.channel-demo-controls')?.remove()

    const statusLabels = {
      connected: ['可用', 'green'],
      disabled: ['已停用', 'gray'],
      revoked: ['授权已撤销', 'gray'],
    }
    const [statusLabel, statusTone] = connection.status === 'binding_pending'
      ? ['核验中', 'amber'] : statusLabels[connection.status] || ['状态未知', 'gray']
    const headingStatus = card.querySelector('.channel-card-title > .chip')
    if (headingStatus) {
      headingStatus.textContent = statusLabel
      headingStatus.dataset.tone = statusTone
    }

    const noteText = connectionNote(connection, flow)
    let note = card.querySelector('.channel-status-note')
    if (noteText) {
      if (!note) {
        note = document.createElement('p')
        note.className = 'channel-status-note'
        card.querySelector('.channel-current-section')?.before(note)
      }
      if (note) {
        note.dataset.status = connection.status
        note.textContent = noteText
      }
    }

    if (connection.status === 'binding_pending') {
      const emptySessions = card.querySelector('.channel-no-sessions')
      if (emptySessions) emptySessions.textContent = '本人私聊核验完成后，会在此显示授权会话和权限。'
    }

    const current = card.querySelector('.channel-current-row')
    if (current) {
      const currentStatus = current.querySelector('.channel-current-copy .chip')
      if (currentStatus) {
        currentStatus.textContent = statusLabel
        currentStatus.dataset.tone = statusTone
      }
      const currentLabel = current.querySelector('.channel-current-copy > span')
      if (currentLabel && connection.status === 'binding_pending') {
        currentLabel.textContent = `本次新连接 · ${flow.currentRecordId}`
      }
    }

    const actions = card.querySelector('.channel-actions')
    if (actions && ctx.model.canManage(ctx.state) && connection.status === 'revoked') {
      const register = actions.querySelector('[data-action="channel-bind"]')
      if (register) {
        register.dataset.action = 'reconnect-register'
        register.dataset.channel = 'wecom'
        register.textContent = '登记连接'
      }
    }
    if (actions && ctx.model.canManage(ctx.state) && connection.status === 'binding_pending') {
      const trial = actions.querySelector('[data-action="channel-try-connection"]')
      actions.replaceChildren()
      const progress = document.createElement('button')
      progress.type = 'button'
      progress.className = 'button primary'
      progress.dataset.action = 'reconnect-continue'
      progress.dataset.channel = 'wecom'
      progress.textContent = '查看核验进度'
      actions.append(progress)
      if (trial) actions.append(trial)
    }

    scheduleOnlineReport(ctx)
    scheduleBindingProgress(ctx)
    return template.innerHTML
  }

  function advanceBindingProgress(ctx, recordId, phase) {
    const flow = demoState(ctx)
    const connection = wecomConnection(ctx)
    if (!flow || flow.currentRecordId !== recordId || flow.phase !== phase
        || connection?.status !== 'binding_pending') return

    if (phase === 'gateway_configuration') {
      flow.configReady = true
      flow.gatewayOnline = true
      flow.gatewayReportedVersion = flow.authorizationVersion
      issueChallenge(flow)
      flow.nextProgressAt = Date.now() + 2_200
    } else if (phase === 'awaiting_challenge' && challengeExpired(flow)) {
      issueChallenge(flow)
      flow.nextProgressAt = Date.now() + 2_200
    } else if (phase === 'awaiting_challenge') {
      flow.directVerified = true
      flow.verifiedSender = ctx.state.actorId
      flow.phase = 'authorization_ready'
      flow.nextProgressAt = null
    }

    ctx.save()
    ctx.render()
    const dialog = document.getElementById('dialog')
    if (dialog?.open && dialog.dataset.reconnectDialog === 'binding') openBindingDialog(ctx)
  }

  function scheduleBindingProgress(ctx) {
    const flow = demoState(ctx)
    const connection = wecomConnection(ctx)
    if (!flow?.nextProgressAt || connection?.status !== 'binding_pending'
        || !['gateway_configuration', 'awaiting_challenge'].includes(flow.phase)) return

    const recordId = flow.currentRecordId
    if (bindingTimers.has(recordId)) return
    const phase = flow.phase
    const delay = Math.max(0, flow.nextProgressAt - Date.now())
    const timer = window.setTimeout(() => {
      bindingTimers.delete(recordId)
      advanceBindingProgress(ctx, recordId, phase)
    }, delay)
    bindingTimers.set(recordId, timer)
  }

  function openRevokeDialog(ctx) {
    ctx.openDialog({
      title: '撤回企业微信鉴权',
      description: '企业微信智能机器人',
      body: `<div class="stack">
        <p>撤回后旧连接停止收发。新连接需重新核验本人私聊和收件权限，撤回历史保留在「接入记录」。</p>
        <div class="banner" data-tone="info">这是离线原型演示，确认后将模拟 Gateway 完成撤回。</div>
      </div>`,
      footer: `<button type="button" class="button secondary" data-action="close">取消</button>
        <button type="button" class="button danger" data-action="reconnect-revoke-confirm" data-channel="wecom">确认撤回鉴权</button>`,
    })
  }

  function confirmRevoke(ctx) {
    const connection = wecomConnection(ctx)
    const flow = demoState(ctx)
    if (!connection || !flow || !['binding_pending', 'connected', 'partial', 'disabled'].includes(connection.status)) {
      ctx.flash('当前连接状态不支持撤回。', 'danger')
      return
    }

    if (connection.status === 'binding_pending') {
      connection.status = 'revoked'
      currentWorkspace(ctx).incidents.unshift({
        at: new Date().toISOString(),
        type: '授权撤回',
        message: '企业微信智能机器人 · 核验中的新连接已撤回；记录保留在接入记录。',
        externalId: '',
        channel: 'wecom',
        kind: 'connection',
        event: 'revoked',
        recordId: flow.currentRecordId,
      })
    } else {
      const result = ctx.model.setConnection(ctx.state, 'wecom', 'revoke')
      if (result.status !== 'saved') {
        ctx.flash(result.message || '撤回未完成。', 'danger')
        return
      }
    }
    flow.phase = 'revoked'
    flow.authorizationVersion += 1
    flow.gatewayOnline = false
    flow.gatewayReportedVersion = null
    flow.onlineReportAt = null
    saveAndRender(ctx, '离线演示中，Gateway 已确认撤回。旧授权历史仍可查看。')
  }

  function registerConnection(ctx) {
    const workspace = currentWorkspace(ctx)
    const previous = wecomConnection(ctx)
    const flow = demoState(ctx)
    if (!workspace || !previous || !flow || previous.status !== 'revoked') {
      ctx.flash('请先完成旧连接的撤回。', 'danger')
      return
    }

    const recordId = demoId(flow.nextRecordNumber)
    flow.nextRecordNumber += 1
    previous.recordId = flow.currentRecordId
    previous.id = `wecom-revoked-${previous.recordId.toLowerCase()}`
    workspace.connections.unshift({
      id: 'wecom',
      recordId,
      name: '企业微信智能机器人',
      status: 'binding_pending',
      sessions: [],
    })
    Object.assign(flow, {
      currentRecordId: recordId,
      phase: 'gateway_configuration',
      authorizationVersion: 1,
      gatewayOnline: false,
      gatewayReportedVersion: null,
      onlineReportAt: null,
      configReady: false,
      challengeCode: '',
      challengeExpiresAt: null,
      senderMappedUser: null,
      verifiedSender: null,
      directVerified: false,
      nextProgressAt: Date.now() + 600 + Math.floor(Math.random() * 501),
    })
    ctx.save()
    ctx.closeDialog()
    ctx.render()
    openBindingDialog(ctx)
    ctx.flash(`已登记新连接 ${recordId}，正在自动核验。`, 'info')
  }

  function issueChallenge(flow) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'
    const sample = new Uint8Array(12)
    crypto.getRandomValues(sample)
    flow.challengeCode = `WB-${Array.from(sample, value => alphabet[value % alphabet.length]).join('')}`
    flow.challengeExpiresAt = Date.now() + 5 * 60 * 1000
    flow.phase = 'awaiting_challenge'
  }

  function challengeExpired(flow) {
    return !flow.challengeExpiresAt || Date.now() >= flow.challengeExpiresAt
  }

  function bindingBody(flow, ctx) {
    const configReady = Boolean(flow.configReady)
    const gatewayReady = Boolean(flow.gatewayOnline
      && flow.gatewayReportedVersion === flow.authorizationVersion)
    const directReady = Boolean(flow.directVerified)
    const ready = flow.phase === 'authorization_ready'
    const rows = [
      ['本机企微配置', configReady, configReady ? '✓ 已核验' : '正在核验获准机器人配置与原收发交接'],
      ['新连接签名范围与 Gateway 在线', gatewayReady, gatewayReady ? '✓ 已核验' : '等待新连接在线'],
      ['本人私聊', directReady, directReady ? '✓ 已核验' : '等待本人私聊核验'],
    ]
    const checkRows = rows.map(([name, isReady, detail], index) => `
      <div class="channel-enable-check-row" data-check-row="${index}" data-ready="${isReady}">
        <strong>${name}</strong><span class="muted small">${detail}</span>
      </div>`).join('')
    const challenge = flow.phase === 'awaiting_challenge' && !directReady
      ? `<div class="highlight-box stack"><p class="small muted">本人私聊核验码 · 短时有效</p><p><code id="reconnect-challenge-code" aria-label="本人私聊核验码">${ctx.h(flow.challengeCode)}</code></p><p>在企业微信向该机器人单独发送核验码，收到匹配消息后会自动继续。</p><p class="small muted">离线样例自动模拟收到并核验。</p></div>`
      : ''
    const authorization = ready
      ? `<div class="banner" data-tone="info"><strong>授权内容</strong><p>将已核验的本人私聊「${ctx.h(flow.verifiedSender)}」映射到当前账号「${ctx.h(ctx.state.actorId)}」，并允许该私聊收件、查询和回复。</p></div>`
      : '<p class="muted small">离线演示正在自动推进核验步骤。</p>'
    return `<div class="stack">
      <p>新连接标识 · <strong>${ctx.h(flow.currentRecordId)}</strong></p>
      ${configReady ? '' : '<p>请由本机操作者在 OpenClaw 配置获准机器人并暂停它的原收发；完成后页面自动核验配置、连接范围和本人私聊。</p>'}
      <div class="channel-enable-check-list" aria-label="企微绑定核验">${checkRows}</div>
      ${challenge}
      ${authorization}
    </div>`
  }

  function openBindingDialog(ctx) {
    const flow = demoState(ctx)
    if (!flow) return
    const ready = bindingReady(ctx)
    ctx.openDialog({
      title: '企微绑定核验',
      description: '本机配置、本人私聊和收件授权逐步核验',
      body: bindingBody(flow, ctx),
      footer: `<button type="button" class="button primary" data-action="reconnect-authorization-confirm" data-channel="wecom"${ready ? '' : ' disabled'}>确认授权</button>`,
    })
    document.getElementById('dialog').dataset.reconnectDialog = 'binding'
  }

  function bindingReady(ctx) {
    const flow = demoState(ctx)
    const connection = wecomConnection(ctx)
    return Boolean(flow && connection?.status === 'binding_pending'
      && flow.configReady && flow.gatewayOnline
      && flow.gatewayReportedVersion === flow.authorizationVersion && flow.directVerified && flow.verifiedSender)
  }

  function confirmAuthorization(ctx) {
    const flow = demoState(ctx)
    const connection = wecomConnection(ctx)
    if (!flow || !connection || !bindingReady(ctx) || flow.phase !== 'authorization_ready') return
    const sessionId = `${flow.currentRecordId.toLowerCase()}-direct`
    connection.sessions = [{
      id: sessionId,
      type: 'direct',
      name: `${flow.verifiedSender}的企微本人私聊`,
      allowIntake: true,
      allowQuery: true,
      allowReply: true,
    }]
    Object.assign(flow, {
      senderMappedUser: ctx.state.actorId,
      authorizationVersion: flow.authorizationVersion + 1,
      phase: 'active',
      gatewayOnline: true,
      gatewayReportedVersion: flow.authorizationVersion + 1,
      onlineReportAt: null,
    })
    connection.status = 'connected'
    saveAndRender(ctx, '企微新连接核验和授权已完成。连接现已可用。')
  }

  function enableReadiness(ctx) {
    const connection = wecomConnection(ctx)
    const flow = demoState(ctx)
    const hasIntake = Boolean(connection?.sessions.some((session) => session.type === 'direct' && session.allowIntake))
    const hasMappedSender = Boolean(flow?.senderMappedUser)
    const currentVersionOnline = Boolean(flow?.gatewayOnline
      && flow.gatewayReportedVersion === flow.authorizationVersion)
    return { currentVersionOnline, hasIntake, hasMappedSender }
  }

  function openEnableDialog(ctx) {
    const flow = demoState(ctx)
    const connection = wecomConnection(ctx)
    if (!flow || !connection || connection.status !== 'disabled') return

    const ready = enableReadiness(ctx)
    const rows = [
      ['Gateway 在线', ready.currentVersionOnline, ready.currentVersionOnline
        ? '✓ 已按当前授权版本核验'
        : '等待 Gateway 按当前授权版本重新确认在线'],
      ['收件会话已授权', ready.hasIntake, ready.hasIntake ? '✓ 已核验' : '○ 未核验'],
      ['发送者映射已核验', ready.hasMappedSender, ready.hasMappedSender ? `✓ 已映射到 ${ctx.h(flow.senderMappedUser)}` : '○ 未核验'],
    ]
    const checkRows = rows.map(([name, isReady, detail], index) => `
      <div class="channel-enable-check-row" data-check-row="${index}" data-ready="${isReady}">
        <strong>${name}</strong><span class="muted small">${detail}</span>
      </div>`).join('')

    ctx.openDialog({
      title: '启用企业微信连接',
      description: '使用当前连接和授权版本核验前置条件',
      body: `<div class="stack">
        <p>连接标识 · <strong>${ctx.h(flow.currentRecordId)}</strong></p>
        <div class="channel-enable-check-list" aria-label="启用前置条件">${checkRows}</div>
        ${ready.currentVersionOnline && ready.hasIntake && ready.hasMappedSender
          ? '<p class="banner" data-tone="info">离线演示的三项启用条件均已核验。</p>'
          : '<p class="banner" data-tone="warning" role="status">等待 Gateway 按当前授权版本确认在线后，即可确认启用。</p>'}
      </div>`,
      footer: `<button type="button" class="button secondary" data-action="close">取消</button>
        <button type="button" class="button primary" data-action="reconnect-enable-confirm" data-channel="wecom"${ready.currentVersionOnline && ready.hasIntake && ready.hasMappedSender ? '' : ' disabled'}>确认启用</button>`,
    })
    document.getElementById('dialog').dataset.reconnectDialog = 'enable'
  }

  function changeConnection(ctx, action) {
    const connection = wecomConnection(ctx)
    const flow = demoState(ctx)
    if (!connection || !flow) return
    const result = ctx.model.setConnection(ctx.state, 'wecom', action)
    if (result.status !== 'saved') {
      ctx.flash(result.message || '连接状态更新未完成。', 'danger')
      return
    }

    if (action === 'disable') {
      flow.authorizationVersion += 1
      flow.gatewayOnline = false
      flow.gatewayReportedVersion = null
      flow.onlineReportAt = Date.now() + 2_000
      flow.phase = 'reconnecting'
    } else if (action === 'enable') {
      flow.gatewayOnline = true
      flow.gatewayReportedVersion = flow.authorizationVersion
      flow.onlineReportAt = null
      flow.phase = 'active'
    }
    saveAndRender(ctx, action === 'disable'
      ? '连接已停用。正在等待 Gateway 按当前授权版本重新确认在线。'
      : '企业微信连接已启用。原会话和权限保持有效。')
  }

  function renderConnections(ctx) {
    const markup = draftChannels.renderConnections(ctx)
    if (!isFlowWorkspace(ctx) || ctx.view.recordId === groupRoute) return markup
    return updateConnectionCard(ctx, markup)
  }

  function action(ctx, name, data) {
    if (!isFlowWorkspace(ctx)) return draftChannels.action(ctx, name, data)

    const managedChannelActions = new Set(['channel-revoke', 'channel-enable', 'channel-disable'])
    const prototypeActions = new Set([
      'reconnect-revoke-confirm', 'reconnect-register', 'reconnect-continue',
      'reconnect-authorization-confirm', 'reconnect-enable-confirm',
    ])
    if ((managedChannelActions.has(name) && data.channel === 'wecom' || prototypeActions.has(name))
        && !ctx.model.canManage(ctx.state)) {
      ctx.flash('连接管理需要工作区管理员权限。', 'danger')
      return true
    }

    switch (name) {
      case 'channel-revoke':
        if (data.channel === 'wecom') openRevokeDialog(ctx)
        else return draftChannels.action(ctx, name, data)
        return true
      case 'reconnect-revoke-confirm': confirmRevoke(ctx); return true
      case 'reconnect-register': registerConnection(ctx); return true
      case 'reconnect-continue': openBindingDialog(ctx); return true
      case 'reconnect-authorization-confirm': confirmAuthorization(ctx); return true
      case 'channel-enable':
        if (data.channel === 'wecom') openEnableDialog(ctx)
        else return draftChannels.action(ctx, name, data)
        return true
      case 'reconnect-enable-confirm': {
        const ready = enableReadiness(ctx)
        if (!ready.currentVersionOnline || !ready.hasIntake || !ready.hasMappedSender) {
          ctx.flash('等待 Gateway 按当前授权版本重新确认在线，暂不能启用。', 'warning')
          return true
        }
        changeConnection(ctx, 'enable')
        return true
      }
      case 'channel-disable':
        if (data.channel === 'wecom') changeConnection(ctx, 'disable')
        else return draftChannels.action(ctx, name, data)
        return true
      default: return draftChannels.action(ctx, name, data)
    }
  }

  function change(ctx, control) {
    return draftChannels.change(ctx, control)
  }

  window.P3Channels = {
    ...draftChannels,
    renderConnections,
    action,
    change,
  }
})();
