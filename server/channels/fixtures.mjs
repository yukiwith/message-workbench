// 两种载荷只用于演示适配边界，字段由本项目自定义。
export const wecomFixtureAdapter = {
  id: 'wecom',
  normalizeIncoming(event) {
    return {
      messageId: event.id,
      conversationId: event.room,
      senderId: event.member,
      occurredAt: event.createdAt,
      text: event.content,
    }
  },
}

export const wechatFixtureAdapter = {
  id: 'wechat',
  normalizeIncoming(event) {
    return {
      messageId: event.message.id,
      conversationId: event.conversationId,
      senderId: event.from,
      occurredAt: event.message.sentAt,
      text: event.message.text,
    }
  },
}

export const fixtureAdapters = [wecomFixtureAdapter, wechatFixtureAdapter]

export const fixtureConnections = [
  { id: 'wecom-demo', workspaceId: 'demo', channelId: 'wecom' },
  { id: 'wechat-demo', workspaceId: 'demo', channelId: 'wechat' },
]

export const wecomEvent = {
  id: 'message-001',
  room: 'release-team',
  member: 'release-owner',
  createdAt: '2026-12-15T01:00:00.000Z',
  content: '构建失败。请在今天 18:00 前补上配置文件并重跑构建。',
}

export const wechatEvent = {
  from: 'personal-user',
  conversationId: 'personal-inbox',
  message: {
    id: 'message-001',
    sentAt: '2026-12-15T02:00:00.000Z',
    text: '12 月 19 日 10:00 到 11:00 在图书馆参加读书分享。',
  },
}
