import { randomUUID } from 'node:crypto'
import { hashPassword } from '../../../server/access/password.mjs'
import { createAccessServices } from '../../../server/access/index.mjs'
import { createLocalAccount } from '../../../server/local/accounts.mjs'
import { initializeInstance } from '../../../server/storage/initialize.mjs'

const dayMs = 24 * 60 * 60 * 1000

export const motionDemoPassword = 'motion-demo'

function localDateTime(daysFromToday, hour, minute = 0) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date())
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]))
  const utc = Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day) + daysFromToday, hour - 8, minute)
  return new Date(utc).toISOString()
}

function addMessage(access, userId, workspaceId, text, item, visibility = 'workspace') {
  const receipt = access.messages.submit(userId, workspaceId, randomUUID(), { text })
  if (item) {
    const message = access.messages.get(userId, workspaceId, receipt.messageId)
    access.items.review(userId, workspaceId, receipt.messageId, randomUUID(), {
      decision: 'manual', item, expectedVersion: message.version,
    })
  }
  if (visibility === 'workspace') {
    const message = access.messages.get(userId, workspaceId, receipt.messageId)
    if (message.visibility !== 'workspace') {
      access.messages.changeVisibility(userId, workspaceId, receipt.messageId, {
        expectedVersion: message.version, visibility: 'workspace',
      })
    }
  }
  return receipt.messageId
}

function seedChannels(db, access, owner, workspaceId) {
  const capabilities = {
    intake: 'available', query: 'available', reply: 'available', group: 'available',
    media: 'unavailable', proactive: 'unavailable',
  }
  const pending = access.connections.create(owner.userId, workspaceId, randomUUID(), {
    channel: 'wecom', label: '发布机器人 · 演示状态',
  }).view
  const bound = access.connections.recordVerifiedBinding(pending.id, {
    authorizationVersion: pending.authorizationVersion,
    providerAccountId: 'motion-demo-wecom',
    capabilities,
    conversations: [
      { providerConversationId: 'motion-release-direct', type: 'direct', displayName: '发布工作台私聊', verifiedAt: new Date().toISOString() },
      { providerConversationId: 'motion-release-group', type: 'group', displayName: '发布测试群', verifiedAt: new Date().toISOString() },
    ],
    senders: [{ providerSenderId: 'motion-demo-sender', displayName: '林宁', verifiedAt: new Date().toISOString() }],
  })
  const conversations = access.conversations.listConversations(owner.userId, workspaceId, pending.id, {}).items
  for (const conversation of conversations) {
    access.conversations.putConversation(owner.userId, workspaceId, pending.id, conversation.id, {
      expectedVersion: conversation.version,
      allowIntake: true,
      allowQuery: true,
      allowReply: true,
    })
  }

  const now = Date.now()
  db.prepare(`
    UPDATE connections
    SET status = 'enabled', gateway_state = 'online', gateway_observed_at = ?,
      gateway_reported_authorization_version = authorization_version, intake_authorized_at = ?
    WHERE id = ?
  `).run(now, now, pending.id)

  const secondary = access.connections.create(owner.userId, workspaceId, randomUUID(), {
    channel: 'wechat', label: '个人微信助手 · 待启用',
  }).view
  access.connections.recordVerifiedBinding(secondary.id, {
    authorizationVersion: secondary.authorizationVersion,
    providerAccountId: 'motion-demo-wechat',
    capabilities: {
      intake: 'available', query: 'conditional', reply: 'available', group: 'unavailable',
      media: 'unavailable', proactive: 'unavailable',
    },
    conversations: [{
      providerConversationId: 'motion-personal-direct', type: 'direct', displayName: '林宁私聊',
      verifiedAt: new Date().toISOString(),
    }],
    senders: [{ providerSenderId: 'motion-personal-sender', displayName: '林宁', verifiedAt: new Date().toISOString() }],
  })

  return { primaryConnectionId: pending.id, primaryConnection: bound, secondaryConnectionId: secondary.id }
}

export function seedMotionFixture(db, { hasHistoricalBackups } = {}) {
  const owner = initializeInstance(db, {
    username: 'admin', passwordHash: hashPassword(motionDemoPassword), workspaceName: '发布工作区',
  })
  const member = createLocalAccount(db, {
    username: 'member', passwordHash: hashPassword(motionDemoPassword),
  })
  const access = createAccessServices(db, { hasHistoricalBackups })
  access.workspaces.putMember(owner.userId, owner.workspaceId, member.userId, {
    expectedVersion: null, role: 'member', status: 'active', permissions: [],
  })
  access.userPreferences.patch(owner.userId, { workspaceId: owner.workspaceId })
  access.userPreferences.patch(member.userId, { workspaceId: owner.workspaceId })

  const personalWorkspace = access.workspaces.create(owner.userId, randomUUID(), { name: '个人工作区' }).view
  const emptyWorkspace = access.workspaces.create(owner.userId, randomUUID(), { name: '空白工作区' }).view
  const base = Date.now()
  const nearExpiry = new Date(base + 45 * 60 * 1000).toISOString()
  const channels = seedChannels(db, access, owner, owner.workspaceId)

  const nearExpiryMessageId = addMessage(access, owner.userId, owner.workspaceId,
    '请在 45 分钟内确认发布清单的归档位置，并通知值班同事。', {
      kind: 'todo', title: '确认发布清单归档位置', action: '检查归档目录并通知值班同事',
      assignee: { displayName: '林宁', userId: owner.userId }, dueAt: nearExpiry,
    })
  addMessage(access, owner.userId, owner.workspaceId,
    '今天需要确认预发布包版本，核对校验值后同步给测试组。', {
      kind: 'todo', title: '确认预发布包版本', action: '核对校验值并同步测试组',
      assignee: { displayName: '林宁', userId: owner.userId }, dueAt: localDateTime(0, 18),
    })
  const completedAt = localDateTime(-1, 16)
  const completedMessageId = addMessage(access, owner.userId, owner.workspaceId,
    '补齐本周发布记录并发送给团队，已完成。', {
      kind: 'todo', title: '整理本周发布记录', action: '补齐记录并同步团队',
      assignee: { displayName: '林宁', userId: owner.userId }, dueAt: completedAt,
    })
  const completedItem = access.messages.get(owner.userId, owner.workspaceId, completedMessageId).item
  access.items.complete(owner.userId, owner.workspaceId, completedItem.id, {
    expectedVersion: completedItem.version, state: 'done',
  })

  const notificationMessageId = addMessage(access, owner.userId, owner.workspaceId,
    '发布窗口调整为今晚 20:30，开始前请再次核对预发布包校验值。', {
      kind: 'notification', title: '发布窗口调整', summary: '今晚 20:30 开始，开始前核对预发布包校验值。', priority: 'P1',
    })
  const memberVisibleMessageId = addMessage(access, owner.userId, owner.workspaceId,
    '测试环境构建日志已上传，请在下次同步时一并确认。', {
      kind: 'todo', title: '确认测试环境构建日志', action: '查看日志并反馈异常',
      assignee: { displayName: '林宁', userId: owner.userId }, dueAt: localDateTime(1, 17),
    })

  const retentionMessageId = addMessage(access, owner.userId, owner.workspaceId,
    '待确认一项较早创建的事项，检查它的保留期限提醒。', {
      kind: 'todo', title: '检查临期事项保留期限', action: '核对记录范围并决定后续处理',
      assignee: { displayName: '林宁', userId: owner.userId }, dueAt: null,
    })
  const retentionRaw = db.prepare('SELECT raw_id FROM messages WHERE id = ?').get(retentionMessageId)
  db.prepare('UPDATE raw_messages SET received_at = ? WHERE id = ?')
    .run(Date.now() - 358 * dayMs, retentionRaw.raw_id)

  const personalMessageId = addMessage(access, owner.userId, personalWorkspace.id,
    '整理个人预约材料，并确认下次日程安排。', {
      kind: 'todo', title: '整理个人预约材料', action: '核对预约材料和日程',
      assignee: { displayName: '林宁', userId: owner.userId }, dueAt: localDateTime(2, 17),
    })

  const scheduleStart = localDateTime(0, 14, 30)
  const scheduleEnd = localDateTime(0, 15, 30)
  const scheduleMessageId = addMessage(access, owner.userId, owner.workspaceId,
    '今天安排一次发布进度同步，预计持续一小时。', {
      kind: 'schedule', title: '发布进度同步', startAt: scheduleStart, endAt: scheduleEnd,
      summary: '与测试组确认当前发布进度。',
    })
  addMessage(access, owner.userId, owner.workspaceId,
    '明天下午安排跨团队联调，讨论接口变更和验收安排。', {
      kind: 'schedule', title: '跨团队联调', startAt: localDateTime(1, 15), endAt: localDateTime(1, 16),
      summary: '核对接口变更和验收安排。',
    })
  const reviewMessageId = addMessage(access, owner.userId, owner.workspaceId,
    '把那份记录尽快发给测试组。', null, 'private')

  addMessage(access, member.userId, owner.workspaceId,
    '请核对发布测试清单，完成后更新事项状态。', {
      kind: 'todo', title: '核对发布测试清单', action: '核对清单并更新事项状态',
      assignee: { displayName: 'member', userId: member.userId }, dueAt: localDateTime(0, 17),
    })
  addMessage(access, member.userId, owner.workspaceId,
    '本轮测试反馈已汇总，发布前请再核对一遍。', {
      kind: 'notification', title: '测试反馈已汇总', summary: '发布前核对汇总的测试反馈。', priority: 'P2',
    }, 'private')
  addMessage(access, member.userId, owner.workspaceId,
    '请尽快补齐上次联调的反馈。', null, 'private')

  const retention = access.data.retentionStatus(owner.userId, owner.workspaceId)
  if (!retention.expiringItems.some(item => item.title === '检查临期事项保留期限')) {
    throw new Error('合成留存样例未出现在未来 14 天到期清单中。')
  }

  return {
    access,
    owner,
    memberUserId: member.userId,
    workspaces: { release: owner.workspaceId, personal: personalWorkspace.id, empty: emptyWorkspace.id },
    messages: {
      nearExpiryMessageId, retentionMessageId, notificationMessageId, memberVisibleMessageId,
      scheduleMessageId, reviewMessageId, personalMessageId,
    },
    retention,
    channels,
  }
}
