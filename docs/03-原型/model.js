(() => {
  const DEMO_NOW = '2026-12-15T06:30:00.000Z'
  const STORAGE_KEY = 'message-workbench.p3.model.v1'
  const STORAGE_VERSION = 1
  const TIME_ZONE = 'Asia/Shanghai'
  const TIME_ZONES = Object.freeze({
    'Asia/Shanghai': '中国标准时间',
    'Asia/Tokyo': '日本标准时间',
    UTC: '协调世界时',
  })

  const AI_SCENARIOS = new Set(['available', 'unreachable', 'unauthorized', 'invalid-output'])
  const AI_CONFIG_KEYS = ['provider', 'baseUrl', 'modelId', 'credentialRef', 'credentialReady', 'timeoutSeconds', 'scenario']

  function defaultAiConfig(provider = 'local') {
    if (provider === 'local') {
      return {
        provider: 'local',
        baseUrl: 'http://127.0.0.1:8000/v1',
        modelId: 'demo-text',
        credentialRef: '',
        credentialReady: false,
        timeoutSeconds: 30,
        scenario: 'available',
      }
    }
    if (provider === 'hosted') {
      return {
        provider: 'hosted',
        baseUrl: 'https://model.example.com/v1',
        modelId: 'demo-text',
        credentialRef: 'APPROVED_DEMO_PROFILE',
        credentialReady: true,
        timeoutSeconds: 30,
        scenario: 'available',
      }
    }
    return null
  }

  function aiConfigError(field, message) {
    return { config: null, field, message }
  }

  function validateAiConfig(input, fallback = null) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return aiConfigError('ai', 'AI 配置格式无效。')
    }
    const provider = Object.hasOwn(input, 'provider') ? input.provider : fallback?.provider ?? 'local'
    const defaults = defaultAiConfig(provider)
    if (!defaults) return aiConfigError('provider', '请选择本机或托管 AI 提供方。')
    const base = fallback?.provider === provider ? fallback : defaults
    const config = Object.fromEntries(AI_CONFIG_KEYS.map((key) => [
      key,
      Object.hasOwn(input, key) && input[key] !== undefined ? input[key] : base[key],
    ]))

    if (typeof config.baseUrl !== 'string' || !config.baseUrl.trim()) {
      return aiConfigError('baseUrl', '服务地址必填。')
    }
    let url
    try {
      url = new URL(config.baseUrl.trim())
    } catch {
      return aiConfigError('baseUrl', '服务地址格式无效，请输入完整的 HTTP(S) 地址。')
    }
    if (!['http:', 'https:'].includes(url.protocol)) {
      return aiConfigError('baseUrl', '服务地址仅支持 HTTP 或 HTTPS。')
    }
    if (url.username || url.password) {
      return aiConfigError('baseUrl', '服务地址不能包含用户名或密码。')
    }
    if (config.baseUrl.includes('?')) {
      return aiConfigError('baseUrl', '服务地址不能包含查询参数。')
    }
    if (config.baseUrl.includes('#')) {
      return aiConfigError('baseUrl', '服务地址不能包含片段标识。')
    }
    if (provider === 'local') {
      if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname)) {
        return aiConfigError('baseUrl', '本机 AI 地址必须使用 localhost、127.0.0.1 或 [::1] 回环地址。')
      }
    } else if (url.protocol !== 'https:') {
      return aiConfigError('baseUrl', '托管 AI 地址必须使用 HTTPS。')
    }

    if (typeof config.modelId !== 'string') {
      return aiConfigError('modelId', '模型标识必填，且长度不能超过 120 个字符。')
    }
    config.modelId = config.modelId.trim()
    if (!config.modelId || config.modelId.length > 120) {
      return aiConfigError('modelId', '模型标识必填，且长度不能超过 120 个字符。')
    }
    if (typeof config.credentialRef !== 'string') {
      return aiConfigError('credentialRef', '环境变量名称格式无效。')
    }
    config.credentialRef = config.credentialRef.trim()
    const credentialRefIsValid = !config.credentialRef || /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(config.credentialRef)
    if (!credentialRefIsValid) {
      return aiConfigError('credentialRef', '环境变量名称格式无效，只允许字母、数字和下划线，且不能以数字开头。')
    }
    if (provider === 'hosted' && !config.credentialRef) {
      return aiConfigError('credentialRef', '托管 AI 必须填写环境变量名称。')
    }
    if (typeof config.credentialReady !== 'boolean') {
      return aiConfigError('credentialReady', '凭据就绪状态无效。')
    }
    if (!Number.isInteger(config.timeoutSeconds) || config.timeoutSeconds < 1 || config.timeoutSeconds > 300) {
      return aiConfigError('timeoutSeconds', '连接超时需为 1 至 300 秒的整数。')
    }
    if (!AI_SCENARIOS.has(config.scenario)) {
      return aiConfigError('scenario', '模拟检查结果无效。')
    }

    config.baseUrl = url.toString().replace(/\/$/u, '')
    return { config, field: '', message: '' }
  }

  function normalizeAiConfig(input, fallback = null) {
    return validateAiConfig(input, fallback).config
  }

  function aiAvailability(ai) {
    if (ai == null) return { status: 'saved', message: '旧版离线演示配置可用。' }
    const validation = validateAiConfig(ai)
    const config = validation.config
    if (!config) return { status: 'unavailable', field: validation.field, message: validation.message }
    if (config.credentialRef && !config.credentialReady) {
      return { status: 'unavailable', field: 'credentialReady', message: '模拟预登记模型未就绪，请更换离线预设或切换人工复核。' }
    }
    if (config.scenario === 'unreachable') {
      return { status: 'unavailable', field: 'baseUrl', message: '离线模拟：预设模型当前不可用，原文仍可保留并待复核。' }
    }
    if (config.scenario === 'unauthorized') {
      return { status: 'unavailable', field: 'credentialRef', message: '离线模拟：预设模型拒绝了样例请求，原文仍可保留并待复核。' }
    }
    if (config.scenario === 'invalid-output') {
      return { status: 'unavailable', field: 'scenario', message: '离线模拟：样例结果未通过结构或证据校验，消息将保留待复核。' }
    }
    return { status: 'saved', message: '离线模拟样例可用。' }
  }

  const SAMPLES = [
    {
      id: 'release',
      label: '开发发布待办',
      text: '发布前请陈工在明天 18:00 前重跑构建，并确认结果',
      channel: 'wecom',
      sentAt: '2026-12-15T02:00:00.000Z',
    },
    {
      id: 'appointment',
      label: '个人预约日程',
      text: '预约已确认，2026 年 12 月 18 日 14:30 到服务大厅办理，预计半小时',
      channel: 'wechat',
      sentAt: '2026-12-15T02:00:00.000Z',
    },
    {
      id: 'notice',
      label: '团队变更通知',
      text: '发布窗口调整为 12 月 18 日 21:00，请知悉',
      channel: 'wecom',
      sentAt: '2026-12-15T02:00:00.000Z',
    },
    {
      id: 'ambiguous',
      label: '时间含混待复核',
      text: '下周找一天去办，时间再定',
      channel: 'wechat',
      sentAt: '',
    },
    {
      id: 'failure',
      label: '模型失败与重试',
      text: '构建失败。请在今天 18:00 前补上配置文件并重跑构建。',
      channel: 'wecom',
      sentAt: '2026-12-15T02:00:00.000Z',
    },
    {
      id: 'attachment',
      label: '附件不可用',
      text: '请查看附件中的会议安排，按确认时间参加。',
      channel: 'wechat',
      sentAt: '2026-12-15T02:00:00.000Z',
    },
  ]

  const sampleById = new Map(SAMPLES.map((sample) => [sample.id, sample]))
  const sampleByText = new Map(SAMPLES.map((sample) => [sample.text, sample]))

  function emptyFields() {
    return {
      action: '',
      owner: '',
      dueAt: '',
      summary: '',
      priority: '',
      startAt: '',
      endAt: '',
    }
  }

  function emptyEvidence() {
    return { title: '', ...emptyFields() }
  }

  function strictUtc(value) {
    if (typeof value !== 'string' || !value) return false
    const date = new Date(value)
    return Number.isFinite(date.getTime())
      && value.length === 24
      && date.toISOString() === value
  }

  function dateParts(value, timeZone) {
    if (!strictUtc(value)) return null
    try {
      const values = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(new Date(value))
      const parts = Object.fromEntries(values.map((part) => [part.type, part.value]))
      return {
        year: Number(parts.year),
        month: Number(parts.month),
        day: Number(parts.day),
        hour: Number(parts.hour),
        minute: Number(parts.minute),
        second: Number(parts.second),
      }
    } catch {
      return null
    }
  }

  function localDateKey(value, timeZone) {
    const parts = dateParts(value, timeZone)
    if (!parts) return ''
    return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`
  }

  function localDateTimeToUtc(year, month, day, hour, minute, timeZone) {
    const requested = new Date(0)
    requested.setUTCFullYear(year, month - 1, day)
    requested.setUTCHours(hour, minute, 0, 0)
    if (requested.getUTCFullYear() !== year || requested.getUTCMonth() !== month - 1
      || requested.getUTCDate() !== day || requested.getUTCHours() !== hour || requested.getUTCMinutes() !== minute) return ''
    const target = requested.getTime()
    let guess = target

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const parts = dateParts(new Date(guess).toISOString(), timeZone)
      if (!parts) return ''
      const representedAsUtc = new Date(0)
      representedAsUtc.setUTCFullYear(parts.year, parts.month - 1, parts.day)
      representedAsUtc.setUTCHours(parts.hour, parts.minute, parts.second, 0)
      const correction = target - representedAsUtc.getTime()
      if (correction === 0) return new Date(guess).toISOString()
      guess += correction
    }
    return ''
  }

  function formatDateTime(value, timeZone = TIME_ZONE) {
    if (!strictUtc(value)) return ''
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(new Date(value))
    } catch {
      return ''
    }
  }

  function formatDate(value, timeZone = TIME_ZONE) {
    if (!strictUtc(value)) return ''
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(value))
    } catch {
      return ''
    }
  }

  function workspace(state) {
    if (!state || !Array.isArray(state.workspaces)) return null
    return state.workspaces.find((item) => item.id === state.workspaceId) ?? null
  }

  function canManage(state) {
    return state?.role === 'admin'
  }

  function canReadRecord(state, record) {
    if (!record) return false
    return record.ownerId === state?.actorId || record.sharedToWorkspace === true
  }

  function isRead(state, record) {
    return Boolean(record?.readBy?.includes(state?.actorId))
  }

  function canManageRecord(state, record) {
    return Boolean(record && (record.ownerId === state?.actorId
      || (canManage(state) && record.sharedToWorkspace === true)))
  }

  function getRecord(state, id) {
    const current = workspace(state)
    if (!current || !Array.isArray(current.records)) return null
    return current.records.find((record) => String(record.id) === String(id) && canReadRecord(state, record)) ?? null
  }

  function currentDisclosure(record, sessionId) {
    return record.groupDisclosures.find((item) => item.sessionId === sessionId
      && item.contentVersion === record.contentVersion) ?? null
  }

  function approveGroupDisclosure(state, id, sessionId, summary) {
    const record = getRecord(state, id)
    if (!record || (!canManage(state) && record.ownerId !== state.actorId)) {
      return { status: 'denied', message: '只有事项所有者或工作区管理员可以审批群内摘要。' }
    }
    if (record.kind === 'review' || record.pendingRevision) {
      return { status: 'invalid', message: '待复核事项或待确认的新结果不能审批群内披露。' }
    }
    const currentWorkspace = workspace(state)
    const target = sessionFor(connectionFor(currentWorkspace, 'wecom'), sessionId)
    const text = typeof summary === 'string' ? summary.trim() : ''
    if (!target || target.type !== 'group' || !target.allowQuery
      || connectionFor(currentWorkspace, 'wecom')?.status !== 'connected') {
      return { status: 'invalid', message: '只能为当前已启用查询的企业微信群审批摘要。' }
    }
    if (!text || text.length > 200) return { status: 'invalid', message: '披露摘要需为 1 至 200 个字符。' }
    record.groupDisclosures = record.groupDisclosures.filter((item) => item.sessionId !== sessionId)
    record.groupDisclosures.push({
      sessionId,
      contentVersion: record.contentVersion,
      summary: text,
      approvedBy: state.actorId,
      approvedAt: DEMO_NOW,
    })
    record.history.push({ at: DEMO_NOW, actor: state.actorId, action: 'disclosure-approve', description: `审批在${target.name}披露摘要` })
    return { status: 'saved', record, message: `已为${target.name}审批当前版本的披露摘要。` }
  }

  function revokeGroupDisclosure(state, id, sessionId) {
    const record = getRecord(state, id)
    if (!record || (!canManage(state) && record.ownerId !== state.actorId)) {
      return { status: 'denied', message: '只有事项所有者或工作区管理员可以撤销群内披露。' }
    }
    const existing = record.groupDisclosures.find((item) => item.sessionId === sessionId)
    if (!existing) return { status: 'invalid', message: '当前没有这条群内披露审批。' }
    record.groupDisclosures = record.groupDisclosures.filter((item) => item.sessionId !== sessionId)
    record.history.push({ at: DEMO_NOW, actor: state.actorId, action: 'disclosure-revoke', description: '撤销群内摘要披露' })
    return { status: 'saved', record, message: '群内披露审批已撤销。' }
  }

  function setWorkspaceShare(state, id, shared) {
    const record = getRecord(state, id)
    if (!record || record.ownerId !== state.actorId) {
      return { status: 'denied', message: '只有事项所有者可以修改工作区可见范围。' }
    }
    if (typeof shared !== 'boolean') return { status: 'invalid', message: '可见范围设置无效。' }
    if (record.sharedToWorkspace === shared) return { status: 'saved', record, message: '可见范围没有变化。' }
    record.sharedToWorkspace = shared
    if (!shared) {
      record.groupDisclosures = []
      record.history.push({ at: DEMO_NOW, actor: state.actorId, action: 'private', description: '改为仅自己可见并撤销现有群内披露审批' })
      return { status: 'saved', record, message: '事项已改为仅自己可见，所有群内披露审批已撤销。' }
    }
    record.history.push({ at: DEMO_NOW, actor: state.actorId, action: 'workspace-share', description: '共享给工作区成员' })
    return { status: 'saved', record, message: '事项已共享给工作区成员。群内披露仍需单独审批。' }
  }

  function connectionFor(currentWorkspace, channel) {
    if (!currentWorkspace || !Array.isArray(currentWorkspace.connections)) return null
    return currentWorkspace.connections.find((connection) => connection.id === channel) ?? null
  }

  function sessionFor(connection, sessionId) {
    if (!connection || !Array.isArray(connection.sessions)) return null
    return connection.sessions.find((session) => session.id === sessionId) ?? null
  }

  function session(id, type, name, allowIntake = true, allowQuery = true) {
    return { id, type, name, allowIntake, allowQuery }
  }

  function connection(id, name, status, sessions) {
    return { id, name, status, sessions }
  }

  function makeSource(workspaceId, channel, sessionId, sessionName, externalId, sentAt, receivedAt, sender, timeZone = TIME_ZONE) {
    return {
      channel,
      connectionId: channel,
      sessionId,
      sessionName,
      sender,
      externalId,
      sentAt: sentAt || null,
      receivedAt,
      workspaceId,
      timeZone,
    }
  }

  function makeHistory(receivedAt, action, description, actor = '工作台') {
    return [{ at: receivedAt, actor, action, description }]
  }

  function sourceEvidence(text, evidence) {
    const result = emptyEvidence()
    for (const key of Object.keys(result)) {
      const quote = evidence?.[key]
      result[key] = typeof quote === 'string' && quote && text.includes(quote) ? quote : ''
    }
    return result
  }

  function makeRecord({
    id,
    workspaceId,
    title,
    text,
    extraction,
    source,
    attachmentUnavailable = false,
    ownerId = source.sender,
    done = false,
    read = false,
    groupDisclosures = [],
  }) {
    const fields = { ...emptyFields(), ...(extraction.fields ?? {}) }
    const evidence = sourceEvidence(text, extraction.evidence)
    const description = extraction.kind === 'review'
      ? '保存原文并标记待复核'
      : `保存原文并整理为${extraction.kind === 'todo' ? '待办' : extraction.kind === 'notice' ? '通知' : '日程'}`

    return {
      id,
      title,
      text,
      kind: extraction.kind,
      reason: extraction.reason ?? '',
      ...(extraction.suggestedKind ? { suggestedKind: extraction.suggestedKind } : {}),
      fields,
      evidence,
      manual: [],
      done,
      attachmentUnavailable,
      ownerId,
      sharedToWorkspace: false,
      contentVersion: 1,
      groupDisclosures: [...groupDisclosures],
      pendingRevision: null,
      readBy: read ? [ownerId] : [],
      history: makeHistory(source.receivedAt, 'receive', description),
      source,
    }
  }

  function seedExtraction(kind, values = {}) {
    return {
      kind,
      reason: '',
      ...(values.suggestedKind ? { suggestedKind: values.suggestedKind } : {}),
      fields: { ...emptyFields(), ...(values.fields ?? {}) },
      evidence: { ...emptyEvidence(), ...(values.evidence ?? {}) },
    }
  }

  function fixtureRecord({
    id,
    workspaceId,
    text,
    channel = 'wecom',
    sessionId = 'wecom-dm',
    sessionName = '项目成员私聊',
    externalId = id,
    sentAt = '2026-12-15T02:00:00.000Z',
    receivedAt = '2026-12-15T06:15:00.000Z',
    sender = '林宁',
    title,
    extraction,
    groupDisclosures = [],
    ownerId = sender,
    attachmentUnavailable = false,
    done = false,
    read = false,
  }) {
    return makeRecord({
      id,
      workspaceId,
      text,
      title,
      extraction,
      source: makeSource(workspaceId, channel, sessionId, sessionName, externalId, sentAt, receivedAt, sender, TIME_ZONE),
      ownerId,
      groupDisclosures,
      attachmentUnavailable,
      done,
      read,
    })
  }

  function create() {
    const workspaces = [
      {
        id: 'release',
        name: '发布工作区',
        timeZone: TIME_ZONE,
        members: ['林宁', '周岚'],
        connections: [
          connection('wecom', '企业微信智能机器人', 'connected', [
            session('wecom-dm', 'direct', '项目成员私聊'),
            session('wecom-group', 'group', '发布测试群'),
          ]),
          connection('wechat', '个人微信 ClawBot', 'partial', [
            session('wechat-dm', 'direct', '个人微信私聊'),
          ]),
        ],
        records: [],
        incidents: [
          {
            at: DEMO_NOW,
            type: '授权撤回',
            message: '企业微信智能机器人 · 授权已撤回；历史记录保留在接入记录。',
            externalId: '',
            channel: 'wecom',
            kind: 'connection',
            event: 'revoked',
          },
          {
            at: DEMO_NOW,
            type: '授权撤回',
            message: '个人微信 ClawBot · 授权已撤回；历史记录保留在接入记录。',
            externalId: '',
            channel: 'wechat',
            kind: 'connection',
            event: 'revoked',
          },
        ],
      },
      {
        id: 'personal',
        name: '个人工作区',
        timeZone: TIME_ZONE,
        members: ['林宁', '周岚'],
        connections: [
          connection('wecom', '企业微信智能机器人', 'disabled', [
            session('wecom-dm', 'direct', '项目成员私聊'),
            session('wecom-group', 'group', '发布测试群'),
          ]),
          connection('wechat', '个人微信 ClawBot', 'connected', [
            session('wechat-dm', 'direct', '个人微信私聊'),
          ]),
        ],
        records: [],
        incidents: [],
      },
      {
        id: 'empty',
        name: '空白工作区',
        timeZone: TIME_ZONE,
        members: ['林宁', '周岚'],
        connections: [
          connection('wecom', '企业微信智能机器人', 'unbound', [
            session('wecom-dm', 'direct', '项目成员私聊'),
            session('wecom-group', 'group', '发布测试群'),
          ]),
          connection('wechat', '个人微信 ClawBot', 'unbound', [
            session('wechat-dm', 'direct', '个人微信私聊'),
          ]),
        ],
        records: [],
        incidents: [],
      },
    ]

    const release = workspaces[0]
    const today = '2026-12-15'
    const todayPublicDue = localDateTimeToUtc(2026, 12, 15, 18, 0, TIME_ZONE)
    const todayPrivateDue = localDateTimeToUtc(2026, 12, 15, 17, 0, TIME_ZONE)
    const tomorrowDue = localDateTimeToUtc(2026, 12, 16, 18, 0, TIME_ZONE)
    const yesterdayDue = localDateTimeToUtc(2026, 12, 14, 16, 0, TIME_ZONE)

    release.records.push(
      fixtureRecord({
        id: 'release-01',
        workspaceId: release.id,
        channel: 'wecom',
        sessionId: 'wecom-group',
        sessionName: '发布测试群',
        text: '今天 18:00 前请在群里确认预发布包版本。',
        title: '确认预发布包版本',
        extraction: seedExtraction('todo', {
          fields: { action: '确认预发布包版本', dueAt: todayPublicDue },
          evidence: { title: '确认预发布包版本', action: '确认预发布包版本', dueAt: '今天 18:00 前' },
        }),
        sentAt: '2026-12-15T04:00:00.000Z',
        receivedAt: '2026-12-15T04:00:00.000Z',
        groupDisclosures: [{ sessionId: 'wecom-group', contentVersion: 1, summary: '确认预发布包版本 · 今天 18:00 前', approvedBy: '林宁', approvedAt: '2026-12-15T04:00:00.000Z' }],
      }),
      fixtureRecord({
        id: 'release-02',
        workspaceId: release.id,
        channel: 'wecom',
        sessionId: 'wecom-dm',
        text: '请把测试环境的构建日志发给陈工，今天 17:00 前完成。',
        title: '发送测试环境构建日志',
        extraction: seedExtraction('todo', {
          fields: { action: '把测试环境的构建日志发给陈工', owner: '陈工', dueAt: todayPrivateDue },
          evidence: {
            title: '测试环境的构建日志',
            action: '把测试环境的构建日志发给陈工',
            owner: '陈工',
            dueAt: '今天 17:00 前',
          },
        }),
        sentAt: '2026-12-15T03:45:00.000Z',
        receivedAt: '2026-12-15T03:45:00.000Z',
      }),
      fixtureRecord({
        id: 'release-03',
        workspaceId: release.id,
        sender: '周岚',
        channel: 'wecom',
        sessionId: 'wecom-dm',
        text: SAMPLES[0].text,
        title: '重跑发布构建',
        extraction: seedExtraction('todo', {
          fields: { action: '重跑构建，并确认结果', owner: '陈工', dueAt: tomorrowDue },
          evidence: { title: '重跑构建', action: '重跑构建，并确认结果', owner: '陈工', dueAt: '明天 18:00' },
        }),
      }),
      fixtureRecord({
        id: 'release-04',
        workspaceId: release.id,
        channel: 'wecom',
        sessionId: 'wecom-group',
        sessionName: '发布测试群',
        text: SAMPLES[2].text,
        title: '发布窗口调整',
        extraction: seedExtraction('notice', {
          fields: { summary: SAMPLES[2].text },
          evidence: { title: '发布窗口调整', summary: SAMPLES[2].text },
        }),
        groupDisclosures: [{ sessionId: 'wecom-group', contentVersion: 1, summary: '发布窗口调整为 12 月 18 日 21:00', approvedBy: '林宁', approvedAt: '2026-12-15T04:00:00.000Z' }],
      }),
      fixtureRecord({
        id: 'release-05',
        workspaceId: release.id,
        channel: 'wechat',
        sessionId: 'wechat-dm',
        sessionName: '个人微信私聊',
        text: SAMPLES[3].text,
        title: '预约时间待确认',
        extraction: {
          kind: 'review',
          reason: 'ambiguous',
          suggestedKind: 'schedule',
          fields: emptyFields(),
          evidence: emptyEvidence(),
        },
        sentAt: '',
      }),
      fixtureRecord({
        id: 'release-06',
        workspaceId: release.id,
        channel: 'wecom',
        sessionId: 'wecom-dm',
        text: SAMPLES[4].text,
        title: '构建消息整理失败',
        extraction: {
          kind: 'review',
          reason: 'model',
          suggestedKind: 'todo',
          fields: emptyFields(),
          evidence: emptyEvidence(),
        },
      }),
      fixtureRecord({
        id: 'release-07',
        workspaceId: release.id,
        channel: 'wechat',
        sessionId: 'wechat-dm',
        sessionName: '个人微信私聊',
        text: SAMPLES[5].text,
        title: '附件无法读取',
        extraction: { kind: 'review', reason: 'attachment', fields: emptyFields(), evidence: emptyEvidence() },
        attachmentUnavailable: true,
      }),
      fixtureRecord({
        id: 'release-08',
        workspaceId: release.id,
        channel: 'wecom',
        sessionId: 'wecom-dm',
        text: '请在昨天 16:00 前归档构建产物。',
        title: '归档构建产物',
        extraction: seedExtraction('todo', {
          fields: { action: '归档构建产物', dueAt: yesterdayDue },
          evidence: { title: '归档构建产物', action: '归档构建产物', dueAt: '昨天 16:00 前' },
        }),
        done: true,
      }),
      fixtureRecord({
        id: 'release-09',
        workspaceId: release.id,
        channel: 'wecom',
        sessionId: 'wecom-dm',
        text: '2026 年 12 月 17 日 15:00 至 15:30 参加发布复盘会议。',
        title: '发布复盘会议',
        extraction: seedExtraction('schedule', {
          fields: {
            summary: '参加发布复盘会议',
            startAt: localDateTimeToUtc(2026, 12, 17, 15, 0, TIME_ZONE),
            endAt: localDateTimeToUtc(2026, 12, 17, 15, 30, TIME_ZONE),
          },
          evidence: {
            title: '发布复盘会议',
            summary: '参加发布复盘会议',
            startAt: '2026 年 12 月 17 日 15:00',
            endAt: '至 15:30',
          },
        }),
      }),
    )

    const personal = workspaces[1]
    personal.records.push(
      fixtureRecord({
        id: 'personal-01',
        workspaceId: personal.id,
        channel: 'wechat',
        sessionId: 'wechat-dm',
        sessionName: '个人微信私聊',
        text: SAMPLES[1].text,
        title: '服务大厅办理预约',
        extraction: seedExtraction('schedule', {
          fields: {
            summary: '到服务大厅办理，预计半小时',
            startAt: localDateTimeToUtc(2026, 12, 18, 14, 30, TIME_ZONE),
            endAt: localDateTimeToUtc(2026, 12, 18, 15, 0, TIME_ZONE),
          },
          evidence: {
            title: '服务大厅办理',
            summary: '到服务大厅办理，预计半小时',
            startAt: '2026 年 12 月 18 日 14:30',
            endAt: '预计半小时',
          },
        }),
      }),
      fixtureRecord({
        id: 'personal-02',
        workspaceId: personal.id,
        channel: 'wechat',
        sessionId: 'wechat-dm',
        sessionName: '个人微信私聊',
        text: SAMPLES[3].text,
        title: '办事日期待确认',
        extraction: {
          kind: 'review',
          reason: 'ambiguous',
          suggestedKind: 'schedule',
          fields: emptyFields(),
          evidence: emptyEvidence(),
        },
        sentAt: '',
      }),
      fixtureRecord({
        id: 'personal-03',
        workspaceId: personal.id,
        channel: 'wechat',
        sessionId: 'wechat-dm',
        sessionName: '个人微信私聊',
        text: '请在 2026 年 12 月 16 日 18:00 前确认材料清单。',
        title: '确认材料清单',
        extraction: seedExtraction('todo', {
          fields: {
            action: '确认材料清单',
            dueAt: localDateTimeToUtc(2026, 12, 16, 18, 0, TIME_ZONE),
          },
          evidence: {
            title: '确认材料清单',
            action: '确认材料清单',
            dueAt: '2026 年 12 月 16 日 18:00 前',
          },
        }),
      }),
      fixtureRecord({
        id: 'personal-04',
        workspaceId: personal.id,
        channel: 'wechat',
        sessionId: 'wechat-dm',
        sessionName: '个人微信私聊',
        text: '2026 年 12 月 19 日 23:30 至 2026 年 12 月 20 日 00:30 进行跨日值班交接。',
        title: '跨日值班交接',
        extraction: seedExtraction('schedule', {
          fields: {
            summary: '进行跨日值班交接',
            startAt: localDateTimeToUtc(2026, 12, 19, 23, 30, TIME_ZONE),
            endAt: localDateTimeToUtc(2026, 12, 20, 0, 30, TIME_ZONE),
          },
          evidence: {
            title: '跨日值班交接',
            summary: '进行跨日值班交接',
            startAt: '2026 年 12 月 19 日 23:30',
            endAt: '至 2026 年 12 月 20 日 00:30',
          },
        }),
        sentAt: '2026-12-15T02:00:00.000Z',
        receivedAt: '2026-12-15T02:00:00.000Z',
      }),
    )

    return {
      workspaceId: 'release',
      role: 'admin',
      actorId: '林宁',
      workspaces,
      nextId: 10,
      localSetup: null,
    }
  }

  function configureLocal(state, input = {}) {
    if (!canManage(state)) return { status: 'denied', message: '只有工作区管理员可以保存本机设置。' }
    const currentWorkspace = workspace(state)
    if (!currentWorkspace) return { status: 'invalid', message: '当前工作区不可用。' }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { status: 'invalid', message: '本机设置格式无效。' }
    }

    const name = typeof input.name === 'string' ? input.name.trim() : ''
    const timeZone = input.timeZone
    const modelMode = input.modelMode
    if (!name || name.length > 40) {
      return { status: 'invalid', message: '工作区名称需为 1 至 40 个字符。' }
    }
    if (typeof timeZone !== 'string' || !Object.hasOwn(TIME_ZONES, timeZone)) {
      return { status: 'invalid', message: '请选择支持的工作区时区。' }
    }
    if (!['manual', 'demo'].includes(modelMode)) {
      return { status: 'invalid', message: '请选择演示整理或人工整理模式。' }
    }

    let modelProfile = state.localSetup?.modelProfile ?? ''
    if (modelMode === 'demo') {
      modelProfile = typeof input.modelProfile === 'string' ? input.modelProfile.trim() : ''
      if (!modelProfile || modelProfile.length > 60) {
        return { status: 'invalid', message: '演示配置名称需为 1 至 60 个字符。' }
      }
    }

    let ai
    if (modelMode === 'demo') {
      const currentAi = state.localSetup?.ai ?? null
      const requestedAi = Object.hasOwn(input, 'ai') && input.ai != null
        ? input.ai
        : currentAi ?? defaultAiConfig()
      const validation = validateAiConfig(requestedAi, currentAi)
      ai = validation.config
      if (!ai) return { status: 'invalid', field: validation.field, message: validation.message }
    }

    currentWorkspace.name = name
    currentWorkspace.timeZone = timeZone
    state.localSetup = {
      modelMode,
      modelProfile,
      ...(modelMode === 'demo' ? { ai } : state.localSetup?.ai ? { ai: state.localSetup.ai } : {}),
    }
    return { status: 'saved', message: '本机设置已保存。' }
  }

  function testLocalModel(state, input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { status: 'invalid', message: '整理模式设置无效。' }
    }
    if (input.modelMode === 'manual') {
      return { status: 'saved', message: '人工整理模式已就绪，新消息将进入待复核。' }
    }
    if (input.modelMode !== 'demo') {
      return { status: 'invalid', message: '请选择演示整理或人工整理模式。' }
    }
    const modelProfile = typeof input.modelProfile === 'string' ? input.modelProfile.trim() : ''
    if (!modelProfile || modelProfile.length > 60) {
      return { status: 'invalid', message: '演示配置名称需为 1 至 60 个字符。' }
    }
    const currentWorkspace = workspace(state)
    if (!currentWorkspace) return { status: 'invalid', message: '当前工作区不可用。' }

    const timeZone = input.timeZone ?? currentWorkspace.timeZone
    if (!Object.hasOwn(TIME_ZONES, timeZone)) {
      return { status: 'invalid', message: '请选择支持的工作区时区。' }
    }
    const currentAi = state.localSetup?.ai ?? null
    const requestedAi = Object.hasOwn(input, 'ai') && input.ai != null
      ? input.ai
      : currentAi
    const validation = requestedAi == null ? null : validateAiConfig(requestedAi, currentAi)
    const normalizedAi = validation?.config ?? null
    if (validation && !normalizedAi) {
      return { status: 'invalid', field: validation.field, message: validation.message }
    }
    const availability = aiAvailability(normalizedAi)
    if (availability.status !== 'saved') {
      return { status: 'unavailable', ...(availability.field ? { field: availability.field } : {}), message: availability.message }
    }

    const sampleId = input.sampleId ?? 'release'
    const sample = sampleById.get(sampleId)
    const expectedKind = { release: 'todo', notice: 'notice', appointment: 'schedule', ambiguous: 'review' }[sampleId]
    if (!sample || !expectedKind) {
      return { status: 'invalid', message: '请选择支持的离线样例。' }
    }
    const result = classify(sample.text, sample.sentAt, timeZone, { sampleId: sample.id })
    const evidenceIsValid = Object.values(result.evidence)
      .every((quote) => !quote || sample.text.includes(quote))
    const hasExpectedFields = result.kind === 'todo' ? Boolean(result.fields.action)
      : result.kind === 'notice' ? Boolean(result.fields.summary)
        : result.kind === 'schedule' ? Boolean(result.fields.summary && result.fields.startAt && result.fields.endAt)
          : result.kind === 'review'
    if (result.kind !== expectedKind || !hasExpectedFields || !evidenceIsValid) {
      return { status: 'invalid', message: '本地样例检查未通过，请重新选择整理模式。' }
    }
    return {
      status: 'saved',
      message: `「${modelProfile}」已通过「${sample.label}」离线样例检查。`,
      preview: {
        kind: result.kind,
        title: result.title,
        text: sample.text,
        fields: result.fields,
        evidence: result.evidence,
      },
    }
  }

  function safeLocalStorage() {
    try {
      return typeof window === 'undefined' ? null : window.localStorage
    } catch {
      return null
    }
  }

  function validLocalSetup(localSetup) {
    if (localSetup === null) return true
    if (!localSetup || !['manual', 'demo'].includes(localSetup.modelMode) || typeof localSetup.modelProfile !== 'string') {
      return false
    }
    const profile = localSetup.modelProfile.trim()
    const validAi = !Object.hasOwn(localSetup, 'ai') || localSetup.ai == null || Boolean(normalizeAiConfig(localSetup.ai))
    return validAi && profile.length <= 60 && profile === localSetup.modelProfile
      && (localSetup.modelMode === 'manual' || profile.length > 0)
  }

  function validState(state) {
    const validConnectionStatuses = new Set([
      'connected', 'partial', 'expired', 'disabled', 'revoked', 'unbound',
    ])
    const validKinds = new Set(['todo', 'notice', 'schedule', 'review'])
    const validReason = new Set(['', 'ambiguous', 'missing-time', 'model', 'manual', 'attachment'])
    const validRecords = (records) => records.every((record) => record
      && (typeof record.id === 'string' || typeof record.id === 'number')
      && typeof record.title === 'string'
      && typeof record.text === 'string'
      && validKinds.has(record.kind)
      && validReason.has(record.reason)
      && (record.suggestedKind === undefined || (record.kind === 'review' && validKinds.has(record.suggestedKind)))
      && record.fields && typeof record.fields === 'object'
      && Object.values(record.fields).every((value) => typeof value === 'string')
      && record.evidence && typeof record.evidence === 'object'
      && Object.values(record.evidence).every((value) => typeof value === 'string')
      && Array.isArray(record.manual)
      && typeof record.ownerId === 'string'
      && typeof record.sharedToWorkspace === 'boolean'
      && Number.isInteger(record.contentVersion)
      && record.contentVersion > 0
      && Array.isArray(record.groupDisclosures)
      && record.groupDisclosures.every((approval) => approval
        && typeof approval.sessionId === 'string'
        && Number.isInteger(approval.contentVersion)
        && approval.contentVersion > 0
        && typeof approval.summary === 'string'
        && typeof approval.approvedBy === 'string'
        && strictUtc(approval.approvedAt))
      && (record.pendingRevision === null || Boolean(record.pendingRevision
        && validKinds.has(record.pendingRevision.kind)
        && typeof record.pendingRevision.title === 'string'
        && record.pendingRevision.fields && typeof record.pendingRevision.fields === 'object'
        && Object.values(record.pendingRevision.fields).every((value) => typeof value === 'string')))
      && typeof record.done === 'boolean'
      && Array.isArray(record.readBy)
      && record.readBy.every((member) => typeof member === 'string')
      && typeof record.attachmentUnavailable === 'boolean'
      && Array.isArray(record.history)
      && record.source && typeof record.source === 'object'
      && ['channel', 'connectionId', 'sessionId', 'sessionName', 'sender', 'externalId', 'workspaceId', 'timeZone']
        .every((key) => typeof record.source[key] === 'string')
      && (record.source.sentAt === null || strictUtc(record.source.sentAt))
      && strictUtc(record.source.receivedAt))

    return Boolean(state)
      && (state.role === 'admin' || state.role === 'member')
      && typeof state.actorId === 'string'
      && typeof state.workspaceId === 'string'
      && validLocalSetup(state.localSetup)
      && Number.isInteger(state.nextId)
      && state.nextId > 0
      && Array.isArray(state.workspaces)
      && state.workspaces.length === 3
      && state.workspaces.every((item) => item
        && typeof item.id === 'string'
        && typeof item.name === 'string'
        && typeof item.timeZone === 'string'
        && Array.isArray(item.members)
        && item.members.every((member) => typeof member === 'string')
        && Array.isArray(item.connections)
        && item.connections.every((connection) => connection
          && ['wecom', 'wechat'].includes(connection.id)
          && typeof connection.name === 'string'
          && validConnectionStatuses.has(connection.status)
          && Array.isArray(connection.sessions)
          && connection.sessions.every((session) => session
            && typeof session.id === 'string'
            && ['direct', 'group'].includes(session.type)
            && typeof session.name === 'string'
            && typeof session.allowIntake === 'boolean'
            && typeof session.allowQuery === 'boolean'))
        && Array.isArray(item.records)
        && validRecords(item.records)
        && Array.isArray(item.incidents)
        && item.incidents.every((incident) => incident
          && strictUtc(incident.at)
          && typeof incident.type === 'string'
          && typeof incident.message === 'string'
          && typeof incident.externalId === 'string'))
      && state.workspaces.some((item) => item.id === state.workspaceId)
  }

  function load({ initialWorkspaceId = 'release' } = {}) {
    const storage = safeLocalStorage()
    try {
      const saved = JSON.parse(storage?.getItem(STORAGE_KEY) ?? 'null')
      if (saved?.version === STORAGE_VERSION && saved.state && typeof saved.state === 'object') {
        const state = { ...saved.state }
        state.actorId ??= '林宁'
        for (const item of state.workspaces ?? []) {
          item.members ??= ['林宁', '周岚']
          for (const record of item.records ?? []) {
            record.ownerId ??= record.source?.sender || '林宁'
            record.sharedToWorkspace ??= false
            record.contentVersion ??= 1
            // Old intake checkboxes were not explicit, separately reviewed approvals.
            record.groupDisclosures ??= []
            record.pendingRevision ??= null
            if (!Array.isArray(record.readBy)) {
              record.readBy = record.read ? [record.ownerId] : []
              for (const entry of record.history ?? []) {
                if (['read', 'unread'].includes(entry.action)) entry.actor = record.ownerId
              }
            }
            delete record.read
            delete record.visibleIn
          }
        }
        if (!Object.hasOwn(state, 'localSetup')) {
          state.localSetup = { modelMode: 'demo', modelProfile: '默认演示配置' }
        }
        if (validState(state)) return state
      }
    } catch {
      // A private window, malformed JSON, or disabled storage starts with fresh demo data.
    }
    const initial = create()
    if (initial.workspaces.some(({ id }) => id === initialWorkspaceId)) initial.workspaceId = initialWorkspaceId
    return initial
  }

  function persist(state) {
    if (!validState(state)) return false
    const storage = safeLocalStorage()
    if (!storage) return false
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify({ version: STORAGE_VERSION, state }))
      return true
    } catch {
      return false
    }
  }

  function sourceForReceive(state, currentWorkspace, input, channel, sessionInfo, externalId, sentAt) {
    const receivedAt = DEMO_NOW
    const sessionId = channel === 'web' ? 'web' : sessionInfo.id
    const sessionName = channel === 'web' ? '网页提交' : sessionInfo.name
    const requestedSender = typeof input.sender === 'string' ? input.sender.trim() : ''
    const sender = channel === 'web' ? state.actorId
      : currentWorkspace.members.includes(requestedSender) ? requestedSender
        : state.actorId
    return makeSource(currentWorkspace.id, channel, sessionId, sessionName, externalId, sentAt, receivedAt, sender, currentWorkspace.timeZone)
  }

  function localRelativeTime(text, sourceSentAt, timeZone) {
    if (!sourceSentAt) return ''
    const match = text.match(/(今天|明天|后天)\s*(\d{1,2}):(\d{2})/u)
    if (!match) return ''
    const sent = dateParts(sourceSentAt, timeZone)
    if (!sent) return ''
    const dayOffset = { 今天: 0, 明天: 1, 后天: 2 }[match[1]]
    const date = new Date(Date.UTC(sent.year, sent.month - 1, sent.day + dayOffset))
    return localDateTimeToUtc(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate(),
      Number(match[2]),
      Number(match[3]),
      timeZone,
    )
  }

  function extractedTodo(text, sourceSentAt, timeZone) {
    const dueAt = localRelativeTime(text, sourceSentAt, timeZone)
    const action = text.includes('补上配置文件并重跑构建')
      ? '补上配置文件并重跑构建'
      : '重跑构建，并确认结果'
    const owner = text.includes('陈工') ? '陈工' : ''
    const title = action.includes('配置文件') ? '补齐配置并重跑构建' : '重跑发布构建'
    const dueEvidence = text.match(/(?:今天|明天|后天)\s*\d{1,2}:\d{2}/u)?.[0] ?? ''

    if (!dueAt) {
      return {
        kind: 'review',
        reason: 'missing-time',
        suggestedKind: 'todo',
        title: '发送时间待确认',
        fields: { ...emptyFields(), action, owner },
        evidence: {
          ...emptyEvidence(),
          title: text.includes('重跑构建') ? '重跑构建' : action,
          action,
          owner,
          dueAt: dueEvidence,
        },
      }
    }

    return {
      kind: 'todo',
      reason: '',
      title,
      fields: {
        ...emptyFields(),
        action,
        owner,
        dueAt,
      },
      evidence: {
        ...emptyEvidence(),
        title: text.includes('重跑构建') ? '重跑构建' : action,
        action,
        owner,
        dueAt: dueEvidence,
      },
    }
  }

  function extractedSchedule(text, timeZone) {
    const match = text.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(\d{1,2}):(\d{2})/u)
    if (!match) {
      return {
        kind: 'review',
        reason: 'missing-time',
        suggestedKind: 'schedule',
        title: '预约时间待确认',
        fields: emptyFields(),
        evidence: emptyEvidence(),
      }
    }
    const [, year, month, day, hour, minute] = match
    const startAt = localDateTimeToUtc(Number(year), Number(month), Number(day), Number(hour), Number(minute), timeZone)
    if (!startAt) {
      return { kind: 'review', reason: 'ambiguous', title: '预约时间待确认', fields: emptyFields(), evidence: emptyEvidence() }
    }

    const venueMatch = text.match(/到(.+?)办理/u)
    const meetingMatch = text.match(/参加([^，。；]+(?:会议|预约|办理)?)/u)
    const title = venueMatch
      ? `${venueMatch[1]}办理预约`
      : meetingMatch
        ? meetingMatch[1].replace(/会议$/u, '') + '会议'
        : '个人预约'
    const summaryMatch = text.match(/到[^，。]+|参加[^，。；]+/u)
    const durationQuote = text.match(/预计半小时/u)?.[0] ?? ''
    const endRange = text.slice(match.index + match[0].length).match(/^\s*(?:至|到|[-–—])\s*(?:(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*)?(\d{1,2}):(\d{2})/u)
    const startParts = dateParts(startAt, timeZone)
    let endAt = ''
    let endEvidence = ''

    if (endRange && startParts) {
      const endYear = Number(endRange[1] ?? startParts.year)
      const endMonth = Number(endRange[2] ?? startParts.month)
      const endDay = Number(endRange[3] ?? startParts.day)
      endAt = localDateTimeToUtc(endYear, endMonth, endDay, Number(endRange[4]), Number(endRange[5]), timeZone)
      endEvidence = endRange[0].trim()
    } else if (durationQuote) {
      endAt = new Date(new Date(startAt).getTime() + 30 * 60_000).toISOString()
      endEvidence = durationQuote
    }

    const fields = {
      ...emptyFields(),
      summary: [summaryMatch?.[0] ?? '', durationQuote].filter(Boolean).join('，'),
      startAt,
      endAt,
    }
    const evidence = {
      ...emptyEvidence(),
      title: venueMatch ? venueMatch[0] : meetingMatch?.[0] ?? '',
      summary: [summaryMatch?.[0] ?? '', durationQuote].filter(Boolean).join('，'),
      startAt: match[0],
      endAt: endEvidence,
    }
    if (!endAt || endAt < startAt) {
      return {
        kind: 'review',
        reason: 'ambiguous',
        suggestedKind: 'schedule',
        title,
        fields,
        evidence,
      }
    }

    return {
      kind: 'schedule',
      reason: '',
      title,
      fields,
      evidence,
    }
  }

  function extractedNotice(text) {
    const priorityMatch = text.match(/\bP([0-3])\b/u)
    const title = text.includes('发布窗口调整') ? '发布窗口调整' : '团队通知'
    const summary = text
    return {
      kind: 'notice',
      reason: '',
      title,
      fields: { ...emptyFields(), summary, priority: priorityMatch ? `P${priorityMatch[1]}` : '' },
      evidence: { ...emptyEvidence(), title: title === '团队通知' ? '' : title, summary, priority: priorityMatch?.[0] ?? '' },
    }
  }

  function reviewExtraction(reason, title, suggestedKind = '') {
    return {
      kind: 'review',
      reason,
      ...(suggestedKind ? { suggestedKind } : {}),
      title,
      fields: emptyFields(),
      evidence: emptyEvidence(),
    }
  }

  function classify(text, sourceSentAt, timeZone, options = {}) {
    if (options.simulateFailure) return reviewExtraction('model', '整理失败，原文待复核', 'todo')
    if (options.attachmentUnavailable) return reviewExtraction('attachment', '附件无法读取')

    const matchedSample = sampleByText.get(text)
    const sampleId = options.sampleId ?? matchedSample?.id
    if (sampleId === 'ambiguous') return reviewExtraction('ambiguous', '办事日期待确认', 'schedule')
    if (sampleId === 'attachment') return reviewExtraction('attachment', '附件无法读取')
    if (sampleId === 'release' || sampleId === 'failure') return extractedTodo(text, sourceSentAt, timeZone)
    if (sampleId === 'appointment') return extractedSchedule(text, timeZone)
    if (sampleId === 'notice') return extractedNotice(text)
    if (/\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日\s*\d{1,2}:\d{2}/u.test(text)
      && /(预约|办理|会议)/u.test(text)) {
      return extractedSchedule(text, timeZone)
    }

    if (/(今天|明天|后天|下周|本周)/u.test(text) && !sourceSentAt) {
      return reviewExtraction('missing-time', '发送时间待确认')
    }
    return reviewExtraction('ambiguous', '消息内容待确认')
  }

  function receive(state, input = {}) {
    const currentWorkspace = workspace(state)
    if (!currentWorkspace) return { status: 'invalid', message: '当前工作区不可用。' }
    if (input.workspaceId && input.workspaceId !== currentWorkspace.id) {
      return { status: 'denied', message: '当前账号无权在该工作区提交消息。' }
    }

    const suppliedSample = sampleById.get(input.sampleId)
    const channel = input.channel ?? suppliedSample?.channel
    if (!['web', 'wecom', 'wechat'].includes(channel)) {
      return { status: 'invalid', message: '消息来源无效。' }
    }

    let sessionInfo = null
    let sourceConnection = null
    if (channel !== 'web') {
      sourceConnection = connectionFor(currentWorkspace, channel)
      sessionInfo = sessionFor(sourceConnection, input.sessionId)
      if (!sessionInfo) return { status: 'invalid', message: '当前会话不可用。' }
      if (!['connected', 'partial'].includes(sourceConnection.status)) {
        return { status: 'denied', message: '该连接当前不可接收消息。' }
      }
      if (!sessionInfo.allowIntake) return { status: 'denied', message: '当前会话未获准提交消息。' }
      if (sessionInfo.type === 'group' && channel === 'wecom' && input.mentioned !== true) {
        return { status: 'denied', message: '请在授权群内 @ 机器人后再提交。' }
      }
      if (channel === 'wechat' && sessionInfo.type !== 'direct') {
        return { status: 'denied', message: '个人微信仅接收授权私聊消息。' }
      }
    }

    const text = typeof input.text === 'string' && input.text.trim()
      ? input.text
      : suppliedSample?.text ?? ''
    if (!text) return { status: 'invalid', message: '请先填写要整理的文本。' }

    const useSampleTime = channel !== 'web' && suppliedSample && input.sentAt === undefined
    const sentAtInput = input.sentAt === undefined
      ? useSampleTime ? suppliedSample.sentAt : ''
      : input.sentAt
    const sentAt = sentAtInput || ''
    if (sentAt && !strictUtc(sentAt)) return { status: 'invalid', message: '原消息时间格式无效。' }

    const externalId = typeof input.externalId === 'string' && input.externalId.trim()
      ? input.externalId.trim()
      : suppliedSample
        ? `sample-${suppliedSample.id}`
        : `message-${state.nextId}`
    const sessionId = channel === 'web' ? 'web' : sessionInfo.id
    const existing = currentWorkspace.records.find((record) => record.source.channel === channel
      && record.source.sessionId === sessionId
      && (channel !== 'web' || record.source.sender === state.actorId)
      && record.source.externalId === externalId)
    if (existing) {
      const receivedSender = typeof input.sender === 'string' && currentWorkspace.members.includes(input.sender.trim())
        ? input.sender.trim() : existing.source.sender
      const sameTime = (existing.source.sentAt ?? '') === sentAt
      if (existing.text !== text || existing.source.sender !== receivedSender || !sameTime) {
        currentWorkspace.incidents.push({
          at: DEMO_NOW,
          type: 'message-id-conflict',
          message: '相同消息标识对应的原文或来源信息不一致，已保留首次记录。',
          externalId,
        })
        return { status: 'conflict', record: existing, message: '消息标识发生冲突，已保留首次记录并登记异常。' }
      }
      return { status: 'duplicate', record: existing, message: '这条消息已经收录。' }
    }

    const source = sourceForReceive(state, currentWorkspace, input, channel, sessionInfo, externalId, sentAt)
    const sampleMatchesText = suppliedSample?.text === text
    const attachmentUnavailable = input.attachmentUnavailable === true || (sampleMatchesText && suppliedSample.id === 'attachment')
    const extraction = attachmentUnavailable
      ? classify(text, sentAt, currentWorkspace.timeZone, { attachmentUnavailable: true })
      : state.localSetup?.modelMode === 'manual'
        ? reviewExtraction('manual', '等待人工整理')
        : state.localSetup?.modelMode === 'demo' && aiAvailability(state.localSetup.ai).status === 'unavailable'
          ? reviewExtraction('model', 'AI 配置不可用，原文待复核')
        : classify(text, sentAt, currentWorkspace.timeZone, {
          sampleId: sampleMatchesText ? suppliedSample.id : undefined,
          simulateFailure: input.simulateFailure === true || (sampleMatchesText && suppliedSample.id === 'failure'),
        })
    const record = makeRecord({
      id: `r-${state.nextId}`,
      workspaceId: currentWorkspace.id,
      title: extraction.title,
      text,
      extraction,
      source,
      attachmentUnavailable,
      ownerId: source.sender,
    })

    state.nextId += 1
    currentWorkspace.records.unshift(record)
    return {
      status: 'saved',
      record,
      message: record.kind === 'review' ? '原文已保存，已加入待复核。' : '原文已保存并完成整理。',
    }
  }

  function mergeRetry(record, extraction) {
    const manual = new Set(record.manual)
    const keepExistingResult = record.kind !== 'review' && extraction.kind !== record.kind
    const keepClassification = manual.has('kind') || keepExistingResult
    const kind = keepClassification ? record.kind : extraction.kind
    const useNewFields = kind === extraction.kind
    const fields = emptyFields()
    const evidence = emptyEvidence()

    for (const field of Object.keys(fields)) {
      if (manual.has(field)) fields[field] = record.fields[field] ?? ''
      else if (useNewFields) fields[field] = extraction.fields[field] ?? ''
      else fields[field] = record.fields[field] ?? ''
    }

    for (const field of Object.keys(evidence)) {
      if (manual.has(field) || !useNewFields) evidence[field] = record.evidence[field] ?? ''
      else evidence[field] = extraction.evidence[field] ?? ''
    }

    const title = manual.has('title') || !useNewFields ? record.title : extraction.title
    evidence.title = manual.has('title') || !useNewFields
      ? record.evidence.title ?? ''
      : extraction.evidence.title ?? ''
    const exactEvidence = sourceEvidence(record.text, evidence)
    const reason = keepClassification
      ? record.kind === 'review' ? record.reason : ''
      : extraction.reason ?? ''
    const suggestedKind = keepClassification ? record.suggestedKind : extraction.suggestedKind
    const description = useNewFields
      ? `重新整理为${kind === 'todo' ? '待办' : kind === 'notice' ? '通知' : kind === 'schedule' ? '日程' : '待复核'}，保留人工修订`
      : '本次整理未确认新的字段，保留原事项及其处理状态'

    return { kind, title, reason, suggestedKind, fields, evidence: exactEvidence, description, keepExistingResult }
  }

  function retry(state, id) {
    const record = getRecord(state, id)
    if (!record) return { status: 'denied', message: '当前工作区未找到这条消息。' }
    if (!canManageRecord(state, record)) return { status: 'denied', message: '只有事项所有者或有权管理的管理员可以重新整理。' }
    if (state.localSetup?.modelMode === 'manual') {
      return {
        status: 'invalid',
        record,
        message: '当前设置为人工整理模式，未执行重试。原有整理结果和处理状态已保留。',
      }
    }
    if (state.localSetup?.modelMode === 'demo') {
      const availability = aiAvailability(state.localSetup.ai)
      if (availability.status !== 'saved') {
        return { status: 'unavailable', record, message: `${availability.message} 原有整理结果和处理状态已保留。` }
      }
    }

    const sample = sampleByText.get(record.text)
    const extraction = classify(record.text, record.source.sentAt ?? '', record.source.timeZone ?? workspace(state).timeZone, {
      sampleId: sample?.id,
      attachmentUnavailable: record.attachmentUnavailable || record.reason === 'attachment',
    })
    const merged = mergeRetry(record, extraction)
    record.manual = [...new Set(record.manual)]
    const candidate = {
      kind: merged.kind,
      title: merged.title,
      reason: merged.reason,
      ...(merged.suggestedKind ? { suggestedKind: merged.suggestedKind } : {}),
      fields: merged.fields,
      evidence: merged.evidence,
    }
    const changed = record.kind !== candidate.kind || record.title !== candidate.title
      || JSON.stringify(record.fields) !== JSON.stringify(candidate.fields)
    if (!changed) {
      record.history.push({ at: DEMO_NOW, actor: state.actorId, action: 'retry', description: '重新整理未产生事项内容变化，保留当前结果' })
      return { status: 'saved', record, message: '重新整理未改变当前事项。原结果和处理状态已保留。' }
    }
    record.pendingRevision = candidate
    record.history.push({ at: DEMO_NOW, actor: state.actorId, action: 'retry-pending', description: '产生待确认的新整理结果，当前结果保持生效' })
    return { status: 'saved', record, message: '发现与当前事项不同的新整理结果，请复核后确认或保留当前版本。' }
  }

  function confirmRetry(state, id) {
    const record = getRecord(state, id)
    if (!record || !record.pendingRevision) return { status: 'invalid', message: '没有待确认的新整理结果。' }
    if (!canManageRecord(state, record)) return { status: 'denied', message: '只有事项所有者或有权管理的管理员可以确认新结果。' }
    const candidate = record.pendingRevision
    const changed = record.kind !== candidate.kind || record.title !== candidate.title
      || JSON.stringify(record.fields) !== JSON.stringify(candidate.fields)
    record.kind = candidate.kind
    record.title = candidate.title
    record.reason = candidate.reason ?? ''
    record.fields = { ...emptyFields(), ...candidate.fields }
    record.evidence = sourceEvidence(record.text, candidate.evidence)
    if (candidate.kind === 'review' && candidate.suggestedKind) record.suggestedKind = candidate.suggestedKind
    else delete record.suggestedKind
    record.pendingRevision = null
    if (changed) {
      record.contentVersion += 1
      record.groupDisclosures = []
    }
    record.history.push({
      at: DEMO_NOW,
      actor: state.actorId,
      action: 'retry-confirm',
      description: changed ? '确认新整理结果并更新内容版本' : '确认重新整理结果',
    })
    return { status: 'saved', record, message: changed
      ? '新整理结果已确认，旧版本的群内披露审批已失效。'
      : '新整理结果已确认。' }
  }

  function discardRetry(state, id) {
    const record = getRecord(state, id)
    if (!record || !record.pendingRevision) return { status: 'invalid', message: '没有待放弃的新整理结果。' }
    if (!canManageRecord(state, record)) return { status: 'denied', message: '只有事项所有者或有权管理的管理员可以放弃新结果。' }
    record.pendingRevision = null
    record.history.push({ at: DEMO_NOW, actor: state.actorId, action: 'retry-discard', description: '放弃候选结果并保留当前事项' })
    return { status: 'saved', record, message: '已保留当前事项并放弃新整理结果。' }
  }

  function validOptionalUtc(value) {
    return value === '' || value === null || value === undefined || strictUtc(value)
  }

  function edit(state, id, changes = {}) {
    const record = getRecord(state, id)
    if (!record) return { status: 'denied', message: '当前工作区未找到这条消息。' }
    if (!canManageRecord(state, record)) return { status: 'denied', message: '只有事项所有者或有权管理的管理员可以修订。' }
    const kind = changes.kind ?? record.kind
    if (!['todo', 'notice', 'schedule', 'review'].includes(kind)) {
      return { status: 'invalid', message: '事项类型无效。' }
    }
    const title = typeof changes.title === 'string' ? changes.title.trim() : record.title
    const inputFields = changes.fields ?? {}
    if (!inputFields || typeof inputFields !== 'object' || Array.isArray(inputFields)) {
      return { status: 'invalid', message: '事项字段格式无效。' }
    }
    const fields = { ...emptyFields(), ...record.fields }
    for (const field of Object.keys(fields)) {
      if (Object.hasOwn(inputFields, field)) {
        if (inputFields[field] != null && typeof inputFields[field] !== 'string') {
          return { status: 'invalid', message: '事项字段必须是文本或空值。' }
        }
        fields[field] = typeof inputFields[field] === 'string' ? inputFields[field].trim() : ''
      }
    }

    const applicableFields = {
      todo: ['action', 'owner', 'dueAt'],
      notice: ['summary', 'priority'],
      schedule: ['summary', 'startAt', 'endAt'],
      review: Object.keys(fields),
    }[kind]
    const normalizedFields = emptyFields()
    for (const field of applicableFields) normalizedFields[field] = fields[field]

    if (kind === 'todo' && (!title || !normalizedFields.action)) {
      return { status: 'invalid', message: '待办需要标题和具体动作。' }
    }
    if (kind === 'notice' && !normalizedFields.summary) {
      return { status: 'invalid', message: '通知需要填写摘要。' }
    }
    if (kind === 'notice' && normalizedFields.priority && !['P0', 'P1', 'P2', 'P3'].includes(normalizedFields.priority)) {
      return { status: 'invalid', message: '通知优先级格式无效。' }
    }
    if (!validOptionalUtc(normalizedFields.dueAt) || !validOptionalUtc(normalizedFields.startAt) || !validOptionalUtc(normalizedFields.endAt)) {
      return { status: 'invalid', message: '时间需使用有效的 UTC 时间。' }
    }
    if (kind === 'schedule' && (!normalizedFields.startAt || !normalizedFields.endAt || normalizedFields.endAt < normalizedFields.startAt)) {
      return { status: 'invalid', message: '日程需要有效的起止时间，结束时间不能早于开始时间。' }
    }

    const changed = []
    if (kind !== record.kind) changed.push('kind')
    if (title !== record.title) changed.push('title')
    for (const field of Object.keys(normalizedFields)) {
      if (normalizedFields[field] !== record.fields[field]) changed.push(field)
    }

    const materialChanged = changed.length > 0
    record.kind = kind
    record.title = title
    record.fields = normalizedFields
    record.reason = kind === 'review' ? record.reason || 'ambiguous' : ''
    if (kind !== 'review') delete record.suggestedKind
    record.manual = [...new Set([...record.manual, ...changed])]
    if (materialChanged) {
      record.contentVersion += 1
      record.groupDisclosures = []
      record.pendingRevision = null
    }
    const description = changed.length > 1
      ? `确认事项类型并修订${changed.filter((field) => field !== 'kind').join('、') || '整理结果'}`
      : '确认事项类型'
    record.history.push({
      at: DEMO_NOW,
      actor: state.role === 'admin' ? '工作区管理员' : '工作区成员',
      action: 'edit',
      description,
    })
    return { status: 'saved', record, message: materialChanged
      ? '整理结果已保存，旧版本的群内披露审批已失效。'
      : '整理结果已保存。' }
  }

  function handle(state, id) {
    const record = getRecord(state, id)
    if (!record) return { status: 'denied', message: '当前工作区未找到这条消息。' }
    if (record.kind === 'notice') {
      const alreadyRead = isRead(state, record)
      record.readBy = alreadyRead
        ? record.readBy.filter((member) => member !== state.actorId)
        : [...record.readBy, state.actorId]
      record.history.push({
        at: DEMO_NOW,
        actor: state.actorId,
        action: alreadyRead ? 'unread' : 'read',
        description: alreadyRead ? '取消当前成员的已读标记' : '标记当前成员已读',
      })
      return { status: 'saved', record, message: alreadyRead ? '当前成员的通知已恢复未读。' : '通知已标记为当前成员已读。' }
    }
    if (!canManageRecord(state, record)) return { status: 'denied', message: '只有事项所有者或有权管理的管理员可以更新处理状态。' }
    if (record.kind === 'todo') {
      record.done = !record.done
      record.history.push({
        at: DEMO_NOW,
        actor: state.role === 'admin' ? '工作区管理员' : '工作区成员',
        action: record.done ? 'complete' : 'reopen',
        description: record.done ? '完成待办' : '重新打开待办',
      })
      return { status: 'saved', record, message: record.done ? '待办已完成。' : '待办已重新打开。' }
    }
    return { status: 'invalid', message: '当前事项没有可切换的处理状态。' }
  }

  function setConnection(state, id, action) {
    if (!canManage(state)) return { status: 'denied', message: '只有工作区管理员可以管理连接。' }
    const currentWorkspace = workspace(state)
    if (!currentWorkspace) return { status: 'invalid', message: '当前工作区不可用。' }
    const target = currentWorkspace.connections.find((item) => item.id === id)
    if (!target) return { status: 'invalid', message: '未找到此连接。' }

    const transitions = {
      bind: ['unbound', 'revoked', 'expired'],
      enable: ['disabled', 'partial'],
      disable: ['connected', 'partial'],
      revoke: ['connected', 'partial', 'expired', 'disabled'],
      'demo-expire': ['connected', 'partial', 'disabled'],
      'demo-partial': ['connected', 'disabled', 'expired'],
    }
    if (!Object.hasOwn(transitions, action)) return { status: 'invalid', message: '连接操作无效。' }
    if (!transitions[action].includes(target.status)) return { status: 'invalid', message: '连接当前状态不支持此操作。' }

    const nextStatus = {
      bind: 'connected',
      enable: 'connected',
      disable: 'disabled',
      revoke: 'revoked',
      'demo-expire': 'expired',
      'demo-partial': 'partial',
    }[action]
    target.status = nextStatus
    if (action === 'revoke') {
      currentWorkspace.incidents.unshift({
        at: DEMO_NOW,
        type: '授权撤回',
        message: `${target.name} · 授权已撤回；记录保留在接入记录中。`,
        externalId: '',
        channel: id,
        kind: 'connection',
        event: 'revoked',
      })
    }
    return { status: 'saved', message: `${target.name}已${{
      connected: '启用', disabled: '停用', revoked: '撤回鉴权', expired: '标记授权过期', partial: '设为部分可用',
    }[nextStatus]}。` }
  }

  function query(state, input = {}) {
    const currentWorkspace = workspace(state)
    if (!currentWorkspace) return { status: 'invalid', items: [], message: '当前工作区不可用。' }
    if (input.workspaceId && input.workspaceId !== currentWorkspace.id) {
      return { status: 'denied', items: [], message: '当前会话无权查询该工作区内容。' }
    }
    if (!['today', 'upcoming'].includes(input.command)) {
      return { status: 'invalid', items: [], message: '暂不支持此查询。请在网页查看收件箱。' }
    }

    const targetConnection = connectionFor(currentWorkspace, input.channel)
    const targetSession = sessionFor(targetConnection, input.sessionId)
    if (!targetSession || input.channel === 'web') {
      return { status: 'invalid', items: [], message: '当前会话不可用于查询。请在网页查看工作区事项。' }
    }
    if (!['connected'].includes(targetConnection.status)) {
      return { status: 'inactive', items: [], message: '该连接暂不能用于会话查询，请在网页查看工作区事项。' }
    }
    if (!targetSession.allowQuery || (input.channel === 'wechat' && targetSession.type !== 'direct')) {
      return { status: 'denied', items: [], message: '当前会话没有查询权限，请在网页查看工作区事项。' }
    }
    if (targetSession.type === 'group' && input.mentioned !== true) {
      return { status: 'denied', items: [], message: '授权群查询需要成员主动 @ 机器人。' }
    }
    const requesterId = typeof input.requesterId === 'string' ? input.requesterId.trim() : ''
    if (!requesterId || !currentWorkspace.members.includes(requesterId)) {
      return { status: 'denied', items: [], message: '无法确认当前会话成员身份，暂不返回事项。' }
    }

    const today = localDateKey(DEMO_NOW, currentWorkspace.timeZone)
    const now = new Date(DEMO_NOW).getTime()
    const groupScope = targetSession.type === 'group'
    const visibleRecords = currentWorkspace.records.filter((record) => record.kind !== 'review'
      && (record.ownerId === requesterId || record.sharedToWorkspace === true))
    const records = groupScope
      ? visibleRecords.filter((record) => Boolean(currentDisclosure(record, targetSession.id)))
      : visibleRecords
    const matches = input.command === 'today'
      ? records.filter((record) => record.kind === 'todo'
        && !record.done
        && record.fields.dueAt
        && localDateKey(record.fields.dueAt, currentWorkspace.timeZone) === today)
      : records.filter((record) => record.kind === 'schedule'
        && record.fields.startAt
        && new Date(record.fields.startAt).getTime() >= now)

    const items = matches.map((record) => {
      const approved = groupScope ? currentDisclosure(record, targetSession.id) : null
      return groupScope
        ? { id: record.id, title: approved.summary, summaryOnly: true }
        : {
          id: record.id,
          title: record.title,
          kind: record.kind,
          startAt: record.fields.startAt,
          endAt: record.fields.endAt,
          dueAt: record.fields.dueAt,
          done: record.done,
        }
    })
    return {
      status: 'ok',
      items,
      message: items.length ? `找到 ${items.length} 项安排。` : '当前没有可查询的安排。',
    }
  }

  function clearWorkspace(state) {
    if (!canManage(state)) return { status: 'denied', message: '只有工作区管理员可以清空演示数据。' }
    const currentWorkspace = workspace(state)
    if (!currentWorkspace) return { status: 'invalid', message: '当前工作区不可用。' }
    currentWorkspace.records = []
    currentWorkspace.incidents = []
    return { status: 'saved', message: '当前工作区的演示消息和异常记录已清空。' }
  }

  window.P3Model = {
    DEMO_NOW,
    SAMPLES,
    TIME_ZONES,
    defaultAiConfig,
    aiAvailability,
    workspace,
    getRecord,
    create,
    load,
    persist,
    configureLocal,
    testLocalModel,
    receive,
    retry,
    edit,
    handle,
    setConnection,
    query,
    canManage,
    canReadRecord,
    isRead,
    canManageRecord,
    approveGroupDisclosure,
    revokeGroupDisclosure,
    setWorkspaceShare,
    confirmRetry,
    discardRetry,
    clearWorkspace,
    formatDateTime,
    formatDate,
  }
})()
