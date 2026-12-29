import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import test from 'node:test'
import { launchHeadlessChromePage } from '../scripts/headless-chrome.mjs'
import { registerAccessRoutes } from '../server/access/routes.mjs'
import { createAccessServices } from '../server/access/index.mjs'
import { hashPassword } from '../server/access/password.mjs'
import { workspacePermissions } from '../server/access/permissions.mjs'
import { LOOPBACK } from '../server/local/directory.mjs'
import { buildLocalWeb, createLocalHttp } from '../server/local/http.mjs'
import { initializeInstance } from '../server/storage/initialize.mjs'
import { migrateDatabase } from '../server/storage/migrate.mjs'
import { openSQLite } from '../server/storage/sqlite.mjs'

const password = 'conversation-query-test-password'
const now = Date.parse('2026-12-16T04:00:00.000Z')
const todayDue = '2026-12-16T04:30:00.000Z'
const tomorrowDue = '2026-12-17T01:00:00.000Z'
const verifiedCapabilities = Object.freeze({
  intake: 'available',
  query: 'conditional',
  reply: 'available',
  group: 'available',
  media: 'unavailable',
  proactive: 'unavailable',
})

async function openConversationFixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-query-'))
  const db = openSQLite(path.join(directory, 'workbench.sqlite'))
  await migrateDatabase(db, { backupsDir: path.join(directory, 'backups') })
  const owner = initializeInstance(db, {
    username: 'query-owner',
    passwordHash: hashPassword(password),
    workspaceName: '查询测试工作区 A',
  })
  const access = createAccessServices(db, { now: () => now })
  const app = Fastify({
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  })
  registerAccessRoutes(app, () => access)
  await app.ready()

  t.after(async () => {
    await app.close()
    if (db.isOpen) db.close()
    await rm(directory, { recursive: true, force: true })
  })

  async function login(username) {
    const result = await access.sessions.login({ username, password })
    return {
      cookie: result.setCookie.split(';', 1)[0],
      csrfToken: result.view.csrfToken,
      userId: result.view.user.id,
    }
  }

  async function request(session, method, url, body) {
    const headers = { cookie: session.cookie }
    if (method !== 'GET') {
      headers['content-type'] = 'application/json'
      headers['x-workbench-csrf'] = session.csrfToken
    }
    const response = await app.inject({
      method,
      url,
      headers,
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    })
    return {
      status: response.statusCode,
      body: response.body ? response.json() : null,
      text: response.body,
    }
  }

  function createMember(workspaceId, username, permissions = []) {
    const userId = randomUUID()
    db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(userId, username, hashPassword(password), Date.now())
    access.workspaces.putMember(owner.userId, workspaceId, userId, {
      expectedVersion: null,
      role: 'member',
      status: 'active',
      permissions,
    })
    return userId
  }

  function createConnection(workspaceId, {
    channel = 'wecom',
    label = `查询连接 ${randomUUID().slice(0, 8)}`,
    providerAccountId = `provider-account-${randomUUID()}`,
    conversationRefs = [],
    senderRefs = [],
    capabilities = verifiedCapabilities,
  } = {}) {
    const pending = access.connections.create(owner.userId, workspaceId, randomUUID(), { channel, label }).view
    const bound = access.connections.recordVerifiedBinding(pending.id, {
      authorizationVersion: pending.authorizationVersion,
      providerAccountId,
      capabilities,
      conversations: conversationRefs.map(reference => ({
        displayName: reference.displayName ?? reference.providerConversationId,
        type: reference.type,
        providerConversationId: reference.providerConversationId,
        verifiedAt: new Date(now).toISOString(),
      })),
      senders: senderRefs.map(reference => ({
        displayName: reference.displayName ?? reference.providerSenderId,
        providerSenderId: reference.providerSenderId,
        verifiedAt: new Date(now).toISOString(),
      })),
    })

    // Route enablement remains behind the real M1 capability gate.
    // Queries use an explicit verified-state fixture for this synthetic service test.
    db.prepare("UPDATE connections SET status = 'enabled' WHERE id = ? AND workspace_id = ?")
      .run(pending.id, workspaceId)

    return {
      id: pending.id,
      workspaceId,
      providerAccountId,
      channel,
      authorizationVersion: bound.authorizationVersion,
      conversation(providerConversationId) {
        const row = db.prepare(`
          SELECT id, version FROM conversation_access
          WHERE workspace_id = ? AND connection_id = ? AND provider_conversation_id = ?
        `).get(workspaceId, pending.id, providerConversationId)
        assert.ok(row, `missing fixture conversation ${providerConversationId}`)
        return row
      },
      sender(providerSenderId) {
        const row = db.prepare(`
          SELECT sender_ref, version FROM sender_mappings
          WHERE workspace_id = ? AND connection_id = ? AND provider_sender_id = ?
        `).get(workspaceId, pending.id, providerSenderId)
        assert.ok(row, `missing fixture sender ${providerSenderId}`)
        return row
      },
    }
  }

  async function addItem(userId, workspaceId, {
    kind,
    title,
    action,
    dueAt = null,
    startAt = null,
    endAt = null,
    summary = null,
    visibility = 'private',
  }) {
    const receipt = access.messages.submit(userId, workspaceId, randomUUID(), {
      text: `原文：${title}`,
      occurredAt: new Date(now).toISOString(),
    })
    const before = access.messages.get(userId, workspaceId, receipt.messageId)
    const item = {
      kind,
      title,
      ...(kind === 'todo' ? { action, assignee: null, dueAt } : {}),
      ...(kind === 'schedule' ? { startAt, endAt, ...(summary ? { summary } : {}) } : {}),
      ...(kind === 'notification' ? { summary, priority: null } : {}),
    }
    const reviewed = access.items.review(userId, workspaceId, receipt.messageId, randomUUID(), {
      decision: 'manual',
      expectedVersion: before.version,
      expectedItemVersion: null,
      item,
    }).view

    let message = access.messages.get(userId, workspaceId, receipt.messageId)
    if (visibility === 'workspace') {
      message = access.messages.changeVisibility(userId, workspaceId, receipt.messageId, {
        expectedVersion: message.version,
        visibility,
      })
    }
    return { ...reviewed, messageId: receipt.messageId, messageVersion: message.version }
  }

  return {
    app,
    db,
    owner,
    access,
    request,
    login,
    createMember,
    createConnection,
    addItem,
    async createWorkspace(name) {
      const { view } = access.workspaces.create(owner.userId, randomUUID(), {
        name,
        timeZone: 'Asia/Shanghai',
      })
      return view
    },
  }
}

function conversationEvent(connection, {
  providerConversationId = 'direct-a',
  providerSenderId = 'sender-a',
  conversationType = 'direct',
  mentionsBot = false,
  authorizationVersion = connection.authorizationVersion,
  text = '今天待办',
} = {}) {
  return {
    connectionId: connection.id,
    authorizationVersion,
    providerAccountId: connection.providerAccountId,
    providerConversationId,
    providerSenderId,
    conversationType,
    mentionsBot,
    text,
  }
}

function conversationPath(workspaceId, connectionId, conversationId) {
  return `/api/v1/workspaces/${workspaceId}/connections/${connectionId}/conversations/${conversationId}`
}

function disclosurePath(workspaceId, itemId, conversationId) {
  return `/api/v1/workspaces/${workspaceId}/items/${itemId}/disclosures/${conversationId}`
}

function groupDisclosuresPath(workspaceId, query = '') {
  return `/api/v1/workspaces/${workspaceId}/group-disclosures${query}`
}

function itemPath(workspaceId, itemId) {
  return `/api/v1/workspaces/${workspaceId}/items/${itemId}`
}

async function configureConversation(fixture, connection, session, conversationId, flags) {
  const url = conversationPath(connection.workspaceId, connection.id, conversationId)
  const current = fixture.access.conversations.listConversations(
    fixture.owner.userId, connection.workspaceId, connection.id, {},
  ).items.find(item => item.id === conversationId)
  return fixture.request(session, 'PUT', url, { expectedVersion: current.version, ...flags })
}

test('会话查询只接受精确命令，并按连接版本、成员和工作区范围读取今日待办', async t => {
  const fixture = await openConversationFixture(t)
  const { access, owner, db } = fixture
  const workspaceA = owner.workspaceId
  const memberA = fixture.createMember(workspaceA, 'query-member-a')
  const memberASession = await fixture.login('query-member-a')
  const ownerSession = await fixture.login('query-owner')
  const connectionA = fixture.createConnection(workspaceA, {
    conversationRefs: [
      { providerConversationId: 'direct-a', type: 'direct' },
      { providerConversationId: 'group-a', type: 'group' },
    ],
    senderRefs: [{ providerSenderId: 'sender-a' }],
  })
  const directA = connectionA.conversation('direct-a')
  const senderA = connectionA.sender('sender-a')

  const deniedList = await fixture.request(
    memberASession,
    'GET',
    `/api/v1/workspaces/${workspaceA}/connections/${connectionA.id}/conversations`,
  )
  assert.equal(deniedList.status, 403)

  const listed = await fixture.request(
    ownerSession,
    'GET',
    `/api/v1/workspaces/${workspaceA}/connections/${connectionA.id}/conversations`,
  )
  assert.equal(listed.status, 200, listed.text)
  assert.equal(listed.body.items.some(item => Object.hasOwn(item, 'providerConversationId')), false)
  assert.ok(listed.body.items.some(item => item.id === directA.id))

  const invalidQueryGrant = await fixture.request(
    ownerSession,
    'PUT',
    conversationPath(workspaceA, connectionA.id, directA.id),
    { expectedVersion: directA.version, allowIntake: true, allowQuery: true, allowReply: false },
  )
  assert.equal(invalidQueryGrant.status, 422, invalidQueryGrant.text)

  const allowed = await fixture.request(
    ownerSession,
    'PUT',
    conversationPath(workspaceA, connectionA.id, directA.id),
    { expectedVersion: directA.version, allowIntake: true, allowQuery: true, allowReply: true },
  )
  assert.equal(allowed.status, 200, allowed.text)
  assert.equal(allowed.body.version, directA.version + 1)
  const authorizationAfterConversation = db.prepare('SELECT authorization_version FROM connections WHERE id = ?')
    .get(connectionA.id).authorization_version

  const unchanged = await fixture.request(
    ownerSession,
    'PUT',
    conversationPath(workspaceA, connectionA.id, directA.id),
    { expectedVersion: allowed.body.version, allowIntake: true, allowQuery: true, allowReply: true },
  )
  assert.equal(unchanged.body.version, allowed.body.version)
  assert.equal(db.prepare('SELECT authorization_version FROM connections WHERE id = ?')
    .get(connectionA.id).authorization_version, authorizationAfterConversation)

  const staleVersion = await fixture.request(
    ownerSession,
    'PUT',
    conversationPath(workspaceA, connectionA.id, directA.id),
    { expectedVersion: directA.version, allowIntake: true, allowQuery: true, allowReply: true },
  )
  assert.equal(staleVersion.status, 409)
  assert.equal(staleVersion.body.code, 'VERSION_CONFLICT')

  const senderMapped = await fixture.request(
    ownerSession,
    'PUT',
    `/api/v1/workspaces/${workspaceA}/connections/${connectionA.id}/senders/${senderA.sender_ref}`,
    { expectedVersion: senderA.version, memberUserId: memberA },
  )
  assert.equal(senderMapped.status, 200, senderMapped.text)
  assert.equal(senderMapped.body.memberUserId, memberA)

  const staleEvent = conversationEvent(connectionA)
  assert.equal(access.conversationQueries.resolve(staleEvent), null)
  const currentAuthorizationVersion = db.prepare('SELECT authorization_version FROM connections WHERE id = ?')
    .get(connectionA.id).authorization_version
  const currentEvent = conversationEvent(connectionA, { authorizationVersion: currentAuthorizationVersion })

  const malformedCommands = [
    ' 今天待办',
    '今天待办 ',
    '后续日程。',
    '今天待办\n',
    '今天待办并发给我',
  ]
  for (const text of malformedCommands) {
    assert.equal(access.conversationQueries.resolve({ ...currentEvent, text }), null, `command ${JSON.stringify(text)}`)
  }

  const workspaceB = await fixture.createWorkspace('查询测试工作区 B')
  const memberB = fixture.createMember(workspaceB.id, 'query-member-b')
  const connectionB = fixture.createConnection(workspaceB.id, {
    conversationRefs: [{ providerConversationId: 'direct-a', type: 'direct' }],
    senderRefs: [{ providerSenderId: 'sender-a' }],
  })
  const conversationB = connectionB.conversation('direct-a')
  const senderB = connectionB.sender('sender-a')
  access.conversations.putConversation(owner.userId, workspaceB.id, connectionB.id, conversationB.id, {
    expectedVersion: conversationB.version,
    allowIntake: true,
    allowQuery: true,
    allowReply: true,
  })
  access.conversations.putSender(owner.userId, workspaceB.id, connectionB.id, senderB.sender_ref, {
    expectedVersion: senderB.version,
    memberUserId: memberB,
  })
  const authorizationB = db.prepare('SELECT authorization_version FROM connections WHERE id = ?')
    .get(connectionB.id).authorization_version

  const todayItems = [
    await fixture.addItem(memberA, workspaceA, {
      kind: 'todo', title: 'A 今日待办一', action: '完成事项一', dueAt: todayDue,
    }),
    await fixture.addItem(memberA, workspaceA, {
      kind: 'todo', title: 'A 今日待办二', action: '完成事项二', dueAt: '2026-12-16T05:00:00.000Z',
    }),
    await fixture.addItem(memberA, workspaceA, {
      kind: 'todo', title: 'A 明日待办', action: '稍后处理', dueAt: tomorrowDue,
    }),
  ]
  const completed = todayItems[1]
  access.items.complete(memberA, workspaceA, completed.id, {
    expectedVersion: completed.version,
    state: 'done',
  })
  await fixture.addItem(owner.userId, workspaceA, {
    kind: 'todo', title: 'A 所有者私有待办', action: '不可向成员展示', dueAt: todayDue,
  })
  await fixture.addItem(memberB, workspaceB.id, {
    kind: 'todo', title: 'B 工作区待办', action: '仅限工作区 B', dueAt: todayDue,
  })

  const todayResult = access.conversationQueries.resolve(currentEvent)
  assert.equal(todayResult.command, 'today')
  assert.match(todayResult.text, /A 今日待办一/u)
  assert.doesNotMatch(todayResult.text, /A 今日待办二|A 明日待办|所有者私有|B 工作区待办/u)

  const eventB = conversationEvent(connectionB, { authorizationVersion: authorizationB })
  const resultB = access.conversationQueries.resolve(eventB)
  assert.match(resultB.text, /B 工作区待办/u)
  assert.doesNotMatch(resultB.text, /A 今日待办一|所有者私有/u)

})

test('企微群只返回本群当前版本批准摘要，共享撤回后重新共享需再次审批', async t => {
  const fixture = await openConversationFixture(t)
  const { access, owner } = fixture
  const workspaceId = owner.workspaceId
  const memberId = fixture.createMember(workspaceId, 'query-group-member')
  const ownerSession = await fixture.login('query-owner')
  const connection = fixture.createConnection(workspaceId, {
    conversationRefs: [
      { providerConversationId: 'approved-group', type: 'group' },
      { providerConversationId: 'other-group', type: 'group' },
    ],
    senderRefs: [{ providerSenderId: 'group-sender' }],
  })
  const group = connection.conversation('approved-group')
  const sender = connection.sender('group-sender')
  const groupGrant = await fixture.request(
    ownerSession,
    'PUT',
    conversationPath(workspaceId, connection.id, group.id),
    { expectedVersion: group.version, allowIntake: true, allowQuery: true, allowReply: true },
  )
  assert.equal(groupGrant.status, 200, groupGrant.text)
  const senderGrant = await fixture.request(
    ownerSession,
    'PUT',
    `/api/v1/workspaces/${workspaceId}/connections/${connection.id}/senders/${sender.sender_ref}`,
    { expectedVersion: sender.version, memberUserId: memberId },
  )
  assert.equal(senderGrant.status, 200, senderGrant.text)
  const authorizationVersion = fixture.db.prepare('SELECT authorization_version FROM connections WHERE id = ?')
    .get(connection.id).authorization_version
  const groupEvent = conversationEvent(connection, {
    authorizationVersion,
    providerConversationId: 'approved-group',
    providerSenderId: 'group-sender',
    conversationType: 'group',
    mentionsBot: true,
  })

  const sharedItem = await fixture.addItem(owner.userId, workspaceId, {
    kind: 'todo',
    title: '保密项目的上线任务',
    action: '原文中的详细操作步骤',
    dueAt: todayDue,
    visibility: 'workspace',
  })
  await fixture.addItem(owner.userId, workspaceId, {
    kind: 'todo',
    title: '另一条未批准任务',
    action: '不能发送的详情',
    dueAt: todayDue,
    visibility: 'workspace',
  })

  const approved = await fixture.request(
    ownerSession,
    'PUT',
    disclosurePath(workspaceId, sharedItem.id, group.id),
    {
      state: 'approved',
      expectedVersion: null,
      contentVersion: sharedItem.contentVersion,
      summary: '已批准的群摘要',
    },
  )
  assert.equal(sharedItem.contentVersion, 1, JSON.stringify(sharedItem))
  assert.equal(access.items.get(owner.userId, workspaceId, sharedItem.id).contentVersion, sharedItem.contentVersion)
  assert.equal(approved.status, 201, approved.text)

  const groupResult = access.conversationQueries.resolve(groupEvent)
  assert.equal(groupResult.command, 'today')
  assert.equal(groupResult.text, '已批准的群摘要')
  assert.doesNotMatch(groupResult.text, /保密项目|详细操作步骤|未批准任务/u)

  assert.equal(access.conversationQueries.resolve({ ...groupEvent, mentionsBot: false }), null)
  assert.equal(access.conversationQueries.resolve({ ...groupEvent, providerConversationId: 'other-group' }), null)
  assert.equal(access.conversationQueries.resolve({ ...groupEvent, conversationType: 'direct' }), null)

  const noIntake = await fixture.request(
    ownerSession,
    'PUT',
    conversationPath(workspaceId, connection.id, group.id),
    { expectedVersion: groupGrant.body.version, allowIntake: false, allowQuery: true, allowReply: true },
  )
  assert.equal(noIntake.status, 200, noIntake.text)
  const noIntakeAuthorization = fixture.db.prepare('SELECT authorization_version FROM connections WHERE id = ?')
    .get(connection.id).authorization_version
  const noIntakeResult = access.conversationQueries.resolve({
    ...groupEvent,
    authorizationVersion: noIntakeAuthorization,
  })
  assert.match(noIntakeResult.text, /无法查询事项/u)
  assert.doesNotMatch(noIntakeResult.text, /已批准的群摘要/u)

  const restoredIntake = await fixture.request(
    ownerSession,
    'PUT',
    conversationPath(workspaceId, connection.id, group.id),
    { expectedVersion: noIntake.body.version, allowIntake: true, allowQuery: true, allowReply: true },
  )
  assert.equal(restoredIntake.status, 200, restoredIntake.text)
  const currentAuthorization = fixture.db.prepare('SELECT authorization_version FROM connections WHERE id = ?')
    .get(connection.id).authorization_version
  const currentGroupEvent = { ...groupEvent, authorizationVersion: currentAuthorization }

  const edited = access.items.change(owner.userId, workspaceId, sharedItem.id, {
    expectedVersion: sharedItem.version,
    changes: { title: '已修订的上线任务' },
  })
  const staleSummary = access.conversationQueries.resolve(currentGroupEvent)
  assert.match(staleSummary.text, /当前没有可查询的安排/u)
  assert.doesNotMatch(staleSummary.text, /已批准的群摘要/u)

  const currentDisclosure = access.disclosures.list(owner.userId, workspaceId, sharedItem.id, {}).items[0]
  assert.equal(currentDisclosure.state, 'stale')
  const approvedAgain = await fixture.request(
    ownerSession,
    'PUT',
    disclosurePath(workspaceId, sharedItem.id, group.id),
    {
      state: 'approved',
      expectedVersion: currentDisclosure.version,
      contentVersion: edited.contentVersion,
      summary: '修订后批准的群摘要',
    },
  )
  assert.equal(approvedAgain.status, 200, approvedAgain.text)
  assert.equal(access.conversationQueries.resolve(currentGroupEvent).text, '修订后批准的群摘要')

  const currentMessage = access.messages.get(owner.userId, workspaceId, sharedItem.messageId)
  const hidden = access.messages.changeVisibility(owner.userId, workspaceId, sharedItem.messageId, {
    expectedVersion: currentMessage.version,
    visibility: 'private',
  })
  assert.equal(hidden.visibility, 'private')
  const revokedDisclosure = access.disclosures.list(owner.userId, workspaceId, sharedItem.id, {}).items[0]
  assert.equal(revokedDisclosure.state, 'revoked')
  assert.match(access.conversationQueries.resolve(currentGroupEvent).text, /当前没有可查询的安排/u)

  const reShared = access.messages.changeVisibility(owner.userId, workspaceId, sharedItem.messageId, {
    expectedVersion: hidden.version,
    visibility: 'workspace',
  })
  assert.equal(reShared.visibility, 'workspace')
  assert.equal(access.disclosures.list(owner.userId, workspaceId, sharedItem.id, {}).items[0].state, 'revoked')
  assert.match(access.conversationQueries.resolve(currentGroupEvent).text, /当前没有可查询的安排/u)

  const reapproved = await fixture.request(
    ownerSession,
    'PUT',
    disclosurePath(workspaceId, sharedItem.id, group.id),
    {
      state: 'approved',
      expectedVersion: revokedDisclosure.version,
      contentVersion: edited.contentVersion,
      summary: '重新共享后再次批准',
    },
  )
  assert.equal(reapproved.status, 200, reapproved.text)
  assert.equal(access.conversationQueries.resolve(currentGroupEvent).text, '重新共享后再次批准')

  const staleContentApproval = await fixture.request(
    ownerSession,
    'PUT',
    disclosurePath(workspaceId, sharedItem.id, group.id),
    {
      state: 'approved',
      expectedVersion: reapproved.body.version,
      contentVersion: edited.contentVersion - 1,
      summary: '旧内容版本',
    },
  )
  assert.equal(staleContentApproval.status, 409)
  assert.equal(staleContentApproval.body.code, 'VERSION_CONFLICT')

  const otherConnection = fixture.createConnection(workspaceId, {
    channel: 'wechat',
    conversationRefs: [{ providerConversationId: 'wechat-direct', type: 'direct' }],
    senderRefs: [{ providerSenderId: 'wechat-sender' }],
  })
  const pendingWechat = access.connections.create(owner.userId, workspaceId, randomUUID(), {
    channel: 'wechat', label: '首次核验回滚检查',
  }).view
  const beforeInvalidBinding = fixture.db.prepare('SELECT status, provider_account_id FROM connections WHERE id = ?')
    .get(pendingWechat.id)
  assert.throws(() => access.connections.recordVerifiedBinding(pendingWechat.id, {
    authorizationVersion: pendingWechat.authorizationVersion,
    providerAccountId: `invalid-${randomUUID()}`,
    capabilities: verifiedCapabilities,
    conversations: [{
      providerConversationId: 'wechat-group',
      type: 'group',
      displayName: '无效群',
      verifiedAt: new Date(now).toISOString(),
    }],
  }), error => error.statusCode === 422 && error.code === 'INVALID_INPUT')
  const afterInvalidBinding = fixture.db.prepare('SELECT status, provider_account_id FROM connections WHERE id = ?')
    .get(pendingWechat.id)
  assert.deepEqual(afterInvalidBinding, beforeInvalidBinding)
  assert.equal(fixture.db.prepare('SELECT count(*) AS count FROM conversation_access WHERE connection_id = ?')
    .get(pendingWechat.id).count, 0)

  const unsupportedGroupRow = {
    id: randomUUID(),
    workspaceId,
    connectionId: otherConnection.id,
    providerConversationId: 'unverified-wechat-group',
    providerSenderId: 'wechat-sender',
  }
  fixture.db.prepare(`
    INSERT INTO conversation_access (
      id, workspace_id, connection_id, provider_conversation_id, type,
      label, verified_at, allow_intake, allow_query, allow_reply, version
    ) VALUES (?, ?, ?, ?, 'group', 'fixture group', ?, 1, 1, 1, 1)
  `).run(unsupportedGroupRow.id, workspaceId, otherConnection.id,
    unsupportedGroupRow.providerConversationId, now)
  const unsupportedGroup = access.conversationQueries.resolve(conversationEvent(otherConnection, {
    authorizationVersion: otherConnection.authorizationVersion,
    providerConversationId: unsupportedGroupRow.providerConversationId,
    providerSenderId: unsupportedGroupRow.providerSenderId,
    conversationType: 'group',
    mentionsBot: true,
  }))
  assert.equal(unsupportedGroup, null)
})

test('future schedule query is limited to ten ordered rows', async t => {
  const fixture = await openConversationFixture(t)
  const workspaceId = fixture.owner.workspaceId
  const memberId = fixture.createMember(workspaceId, 'query-upcoming-member')
  const connection = fixture.createConnection(workspaceId, {
    conversationRefs: [{ providerConversationId: 'upcoming-direct', type: 'direct' }],
    senderRefs: [{ providerSenderId: 'upcoming-sender' }],
  })
  const conversation = connection.conversation('upcoming-direct')
  const sender = connection.sender('upcoming-sender')
  fixture.access.conversations.putConversation(fixture.owner.userId, workspaceId, connection.id, conversation.id, {
    expectedVersion: conversation.version,
    allowIntake: true,
    allowQuery: true,
    allowReply: true,
  })
  fixture.access.conversations.putSender(fixture.owner.userId, workspaceId, connection.id, sender.sender_ref, {
    expectedVersion: sender.version,
    memberUserId: memberId,
  })
  for (let index = 0; index < 12; index += 1) {
    await fixture.addItem(memberId, workspaceId, {
      kind: 'schedule',
      title: `有序日程 ${String(index + 1).padStart(2, '0')}`,
      startAt: new Date(now + (index + 1) * 60 * 60 * 1000).toISOString(),
      endAt: null,
    })
  }

  const authorizationVersion = fixture.db.prepare('SELECT authorization_version FROM connections WHERE id = ?')
    .get(connection.id).authorization_version
  const result = fixture.access.conversationQueries.resolve(conversationEvent(connection, {
    providerConversationId: 'upcoming-direct',
    providerSenderId: 'upcoming-sender',
    authorizationVersion,
    text: '后续日程',
  }))
  assert.equal(result.command, 'upcoming')
  assert.equal((result.text.match(/有序日程 /gu) || []).length, 10)
  assert.match(result.text, /有序日程 01/u)
  assert.match(result.text, /有序日程 10/u)
  assert.doesNotMatch(result.text, /有序日程 11|有序日程 12/u)
})

test('会话查询授权要求有效 query 与 reply capability', async t => {
  const fixture = await openConversationFixture(t)
  const workspaceId = fixture.owner.workspaceId
  const ownerSession = await fixture.login('query-owner')
  const capabilities = {
    ...verifiedCapabilities,
    query: 'available',
    reply: 'unavailable',
  }
  const connection = fixture.createConnection(workspaceId, {
    label: '缺少回复能力',
    capabilities,
    conversationRefs: [{ providerConversationId: 'no-reply-direct', type: 'direct' }],
    senderRefs: [{ providerSenderId: 'no-reply-sender' }],
  })
  const conversation = connection.conversation('no-reply-direct')

  const withoutReply = await fixture.request(
    ownerSession,
    'PUT',
    conversationPath(workspaceId, connection.id, conversation.id),
    { expectedVersion: conversation.version, allowIntake: true, allowQuery: true, allowReply: false },
  )
  assert.equal(withoutReply.status, 422, withoutReply.text)

  const unverifiedReply = await fixture.request(
    ownerSession,
    'PUT',
    conversationPath(workspaceId, connection.id, conversation.id),
    { expectedVersion: conversation.version, allowIntake: true, allowQuery: true, allowReply: true },
  )
  assert.equal(unverifiedReply.status, 409, unverifiedReply.text)
  assert.equal(unverifiedReply.body.code, 'CAPABILITY_UNAVAILABLE')
})

test('正式渠道页按版本保存企微群权限，并由仅有披露权限的成员审批和撤销群摘要', {
  timeout: 120_000,
  skip: process.env.MESSAGE_WORKBENCH_CHROME_E2E !== '1' || process.platform !== 'win32'
    ? '需在 Windows 启用隔离 Chrome 页面验收' : false,
}, async t => {
  const fixture = await openConversationFixture(t)
  const { access, owner } = fixture
  const registered = fixture.createConnection(owner.workspaceId, {
    label: '企业微信智能机器人',
    conversationRefs: [
      { providerConversationId: 'group-web', displayName: '发布测试群', type: 'group' },
      { providerConversationId: 'direct-web', displayName: '发布成员私聊', type: 'direct' },
    ],
    senderRefs: [{ providerSenderId: 'sender-web', displayName: '发布测试成员' }],
  })
  const discloserId = fixture.createMember(owner.workspaceId, 'query-discloser', ['items:disclose'])
  const discloserSession = await fixture.login('query-discloser')
  fixture.createMember(owner.workspaceId, 'query-reader')
  const readerSession = await fixture.login('query-reader')
  const group = registered.conversation('group-web')
  const readGroup = () => access.conversations.listConversations(owner.userId, owner.workspaceId, registered.id, {}).items
    .find(item => item.id === group.id)
  const readConnection = () => access.connections.list(owner.userId, owner.workspaceId, {}).items
    .find(item => item.id === registered.id)
  const sharedItem = await fixture.addItem(owner.userId, owner.workspaceId, {
    kind: 'todo', title: '发布跟进样例', action: '核对发布结果', dueAt: todayDue, visibility: 'workspace',
  })
  const privateItem = await fixture.addItem(owner.userId, owner.workspaceId, {
    kind: 'todo', title: '仅所有者可见事项', action: '不应出现在群摘要审批列表', dueAt: todayDue,
  })
  const outsideWorkspace = await fixture.createWorkspace('摘要审批范围外工作区')
  const outsideItem = await fixture.addItem(owner.userId, outsideWorkspace.id, {
    kind: 'todo', title: '其他工作区事项', action: '不得读取', dueAt: todayDue, visibility: 'workspace',
  })
  const files = await buildLocalWeb()
  const reservation = createServer()
  await new Promise((resolve, reject) => reservation.once('error', reject).listen(0, LOOPBACK, resolve))
  const { port } = reservation.address()
  await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()))
  const app = createLocalHttp({ port, files, databaseReady: () => true, getAccess: () => access })
  let browser

  try {
    const url = await app.listen({ host: LOOPBACK, port })
    browser = await launchHeadlessChromePage(url)
    const { connection } = browser
    const evaluate = (fn, ...args) => connection.evaluate(`(${fn})(...${JSON.stringify(args)})`)
    const waitFor = async (description, fn, ...args) => {
      const until = Date.now() + 10_000
      while (Date.now() < until) {
        if (await evaluate(fn, ...args)) return
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      assert.fail(description)
    }
    const click = selector => waitFor(`可点击 ${selector}`, value => {
      const node = document.querySelector(value)
      if (!node?.getClientRects().length || node.disabled) return false
      node.click()
      return true
    }, selector)
    const selectWorkspace = async workspaceName => {
      const currentName = await evaluate(() => document.querySelector('.workspace-menu-name')?.textContent.trim())
      if (currentName === workspaceName) return
      await click('.workspace-menu-trigger')
      await waitFor('工作区选项已打开', () => Boolean(document.querySelector('#workspace-options:not([hidden])')))
      const selected = await evaluate(expectedName => {
        const option = [...document.querySelectorAll('#workspace-options li button')]
          .find(button => button.querySelector(':scope > span')?.textContent.trim() === expectedName)
        if (!option) return false
        option.click()
        return true
      }, workspaceName)
      assert.equal(selected, true, `工作区菜单包含目标工作区 ${workspaceName}`)
      await waitFor('切换后的工作区名称已更新', expectedName =>
        document.querySelector('.workspace-menu-name')?.textContent.trim() === expectedName, workspaceName)
    }
    const openChannelConfiguration = async () => {
      await click('#navigation [data-page="setup"]')
      await waitFor('配置页签组已打开', () => location.hash === '#config/local')
      const clicked = await evaluate(() => {
        const tab = [...document.querySelectorAll('.interface-tabs button')]
          .find(button => button.textContent.trim() === '渠道连接')
        if (!tab) return false
        if (tab.getAttribute('aria-current') !== 'page') tab.click()
        return true
      })
      assert.equal(clicked, true, '配置页签组包含渠道连接')
      await waitFor('渠道连接页签已打开', () => location.hash === '#config/channels')
    }

    await waitFor('真实登录表单已出现', () => Boolean(document.querySelector('#login-username')))
    await evaluate(credentials => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      for (const [selector, value] of Object.entries(credentials)) {
        const input = document.querySelector(selector)
        setValue.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }, { '#login-username': 'query-owner', '#login-password': password })
    await click('[data-testid="login-submit"]')
    await waitFor('管理员工作区菜单已出现', () => Boolean(document.querySelector('.workspace-menu-trigger')))
    await selectWorkspace('查询测试工作区 A')
    assert.equal(await evaluate(() => document.querySelector('.workspace-menu-name')?.textContent.trim()),
      '查询测试工作区 A', '登录后工作区菜单显示授权工作区')
    await openChannelConfiguration()
    await click('.channel-card[data-channel="wecom"] .groups-link')
    await waitFor('群聊列表已读取已登记测试群', () => document.querySelector('.groups-table tbody')?.innerText.includes('发布测试群'))
    assert.equal(await evaluate(() => document.querySelector('.groups-table tbody').innerText.includes('发布成员私聊')), false)
    assert.equal(await evaluate(() => location.hash), `#config/channels/groups/${registered.id}`)

    const puts = []
    connection.on('Network.requestWillBeSent', ({ request }) => {
      if (request.method === 'PUT' && new URL(request.url).pathname === conversationPath(owner.workspaceId, registered.id, group.id)) {
        puts.push(JSON.parse(request.postData))
      }
    })
    await click('.groups-table .group-action .button')
    await click('.permissions-form [name="allowQuery"]')
    await click('#save-permissions')
    await waitFor('开启查询时提示同时允许回复', () => document.querySelector('dialog[open] [role="alert"]')?.innerText.includes('同时允许回复'))
    assert.equal(puts.length, 0, '非法组合在发起保存前提示')

    access.conversations.putConversation(owner.userId, owner.workspaceId, registered.id, group.id, {
      expectedVersion: group.version, allowIntake: true, allowQuery: false, allowReply: false,
    })
    const beforeSave = readConnection()
    await click('.permissions-form [name="allowReply"]')
    await click('#save-permissions')
    await waitFor('权限版本冲突后提示重新读取', () => [...document.querySelectorAll('[role="alert"], [role="status"]')]
      .some(node => node.innerText.includes('权限已被其他操作更新')))
    assert.equal(readGroup().allowQuery, false)

    await click('.groups-table .group-action .button')
    assert.equal(await evaluate(() => document.querySelector('.permissions-form [name="allowIntake"]').checked), true)
    await click('.permissions-form [name="allowReply"]')
    await click('.permissions-form [name="allowQuery"]')
    await click('#save-permissions')
    await waitFor('成功后群聊列表回显三项权限', () => {
      const chips = [...document.querySelectorAll('.groups-table .group-permission .chip[data-tone="green"]')]
      return chips.length === 3 && !document.querySelector('dialog[open]')
    })
    assert.deepEqual(puts, [
      { expectedVersion: group.version, allowIntake: false, allowQuery: true, allowReply: true },
      { expectedVersion: group.version + 1, allowIntake: true, allowQuery: true, allowReply: true },
    ])
    assert.equal(readGroup().version, group.version + 2)
    assert.equal(readGroup().allowQuery, true)
    assert.equal(readConnection().version, beforeSave.version + 1)

    const sender = registered.sender('sender-web')
    const senderGrant = await fixture.request(
      await fixture.login('query-owner'),
      'PUT',
      `/api/v1/workspaces/${owner.workspaceId}/connections/${registered.id}/senders/${sender.sender_ref}`,
      { expectedVersion: sender.version, memberUserId: discloserId },
    )
    assert.equal(senderGrant.status, 200, senderGrant.text)

    const disclosuresPath = groupDisclosuresPath(owner.workspaceId, '?limit=20')
    const discloserWorkspace = await fixture.request(
      discloserSession, 'GET', `/api/v1/workspaces/${owner.workspaceId}`,
    )
    assert.equal(discloserWorkspace.status, 200, discloserWorkspace.text)
    assert.deepEqual(discloserWorkspace.body.permissions, ['items:disclose'])
    const beforeApproval = await fixture.request(discloserSession, 'GET', disclosuresPath)
    assert.equal(beforeApproval.status, 200, beforeApproval.text)
    assert.equal(beforeApproval.body.groups.length, 1)
    assert.deepEqual(beforeApproval.body.groups[0], {
      id: group.id,
      label: '发布测试群',
      connectionStatus: 'enabled',
      canApprove: true,
    })
    assert.deepEqual(beforeApproval.body.items.map(item => item.id), [sharedItem.id])
    assert.equal(beforeApproval.body.items[0].contentVersion, sharedItem.contentVersion)
    assert.deepEqual(beforeApproval.body.items[0].disclosures, [])

    const noDisclosurePermission = await fixture.request(readerSession, 'GET', disclosuresPath)
    assert.equal(noDisclosurePermission.status, 403, noDisclosurePermission.text)
    const privateItemRead = await fixture.request(discloserSession, 'GET', itemPath(owner.workspaceId, privateItem.id))
    assert.equal(privateItemRead.status, 404, privateItemRead.text)
    const outsideItemRead = await fixture.request(discloserSession, 'GET', itemPath(outsideWorkspace.id, outsideItem.id))
    assert.equal(outsideItemRead.status, 404, outsideItemRead.text)
    const outsideWorkspaceRead = await fixture.request(discloserSession, 'GET', groupDisclosuresPath(outsideWorkspace.id))
    assert.equal(outsideWorkspaceRead.status, 404, outsideWorkspaceRead.text)

    const currentAuthorization = fixture.db.prepare('SELECT authorization_version FROM connections WHERE id = ?')
      .get(registered.id).authorization_version
    const groupEvent = conversationEvent(registered, {
      authorizationVersion: currentAuthorization,
      providerConversationId: 'group-web',
      providerSenderId: 'sender-web',
      conversationType: 'group',
      mentionsBot: true,
    })
    const pendingQuery = access.conversationQueries.resolve(groupEvent)
    assert.match(pendingQuery.text, /当前没有可查询的安排/u)
    assert.doesNotMatch(pendingQuery.text, /发布跟进样例|核对发布结果/u)

    await connection.command('Page.reload')
    await waitFor('刷新后从正式群聊路由读回三项权限', () =>
      document.querySelectorAll('.groups-table .group-permission .chip[data-tone="green"]').length === 3)
    await connection.command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    assert.equal(await evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, '群聊页适配窄屏')
    await click('.groups-back')
    await waitFor('返回渠道连接', () => location.hash === '#config/channels' && Boolean(document.querySelector('.channel-grid')))
    await click('.menu-toggle')
    await click('.sidebar .mobile-logout')
    await waitFor('管理员退出后回到登录页', () => Boolean(document.querySelector('#login-username')))
    await connection.command('Emulation.setDeviceMetricsOverride', { width: 1365, height: 900, deviceScaleFactor: 1, mobile: false })

    await evaluate(credentials => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      for (const [selector, value] of Object.entries(credentials)) {
        const input = document.querySelector(selector)
        setValue.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }, { '#login-username': 'query-discloser', '#login-password': password })
    await click('[data-testid="login-submit"]')
    await waitFor('仅有 items:disclose 的成员进入工作台', () => Boolean(document.querySelector('.workspace-menu-trigger')))
    await openChannelConfiguration()
    await click('[data-section="disclosures"]')
    await waitFor('待办数量显示为一项', () => {
      const tab = document.querySelector('[data-section="disclosures"]')
      return tab?.getAttribute('aria-label')?.startsWith('群摘要审批，1 项待处理') === true
    })
    await waitFor('真实页面显示唯一可读的发布跟进事项', () => {
      const form = [...document.querySelectorAll('[data-form="group-disclosure"]')]
        .find(node => node.innerText.includes('发布跟进样例'))
      return Boolean(form?.innerText.includes('本群可见摘要') && form.innerText.includes('审批本群摘要'))
    })
    assert.equal(await evaluate(() => document.querySelector('[data-form="group-disclosure"]')?.innerText.includes('仅所有者可见事项')), false)
    assert.equal(await evaluate(() => document.querySelector('[data-form="group-disclosure"]')?.innerText.includes('其他工作区事项')), false)

    const disclosureWrites = []
    connection.on('Network.requestWillBeSent', ({ request }) => {
      if (request.method === 'PUT'
          && new URL(request.url).pathname === disclosurePath(owner.workspaceId, sharedItem.id, group.id)) {
        disclosureWrites.push(JSON.parse(request.postData))
      }
    })
    const summaryBounds = await evaluate(title => {
      const form = [...document.querySelectorAll('[data-form="group-disclosure"]')]
        .find(node => node.innerText.includes(title))
      const input = form?.querySelector('textarea[name="summary"]')
      if (!input) return null
      const bounds = input.getBoundingClientRect()
      return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
    }, '发布跟进样例')
    assert.ok(summaryBounds, '本群摘要输入框存在')
    await connection.command('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: summaryBounds.x, y: summaryBounds.y, button: 'left', clickCount: 1,
    })
    await connection.command('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: summaryBounds.x, y: summaryBounds.y, button: 'left', clickCount: 1,
    })
    await connection.command('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2,
    })
    await connection.command('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2,
    })
    await connection.command('Input.insertText', { text: '发布完成后回报验证结果' })
    await waitFor('本群摘要输入框已就绪', () => {
      const form = [...document.querySelectorAll('[data-form="group-disclosure"]')]
        .find(node => node.innerText.includes('发布跟进样例'))
      return form?.querySelector('textarea[name="summary"]')?.value === '发布完成后回报验证结果'
    })
    await evaluate(title => {
      const form = [...document.querySelectorAll('[data-form="group-disclosure"]')]
        .find(node => node.innerText.includes(title))
      const button = [...(form?.querySelectorAll('button') ?? [])]
        .find(node => node.innerText.trim() === '审批本群摘要')
      button?.click()
      return Boolean(button)
    }, '发布跟进样例')
    await waitFor('当前版本审批状态回显', () => {
      const form = [...document.querySelectorAll('[data-form="group-disclosure"]')]
        .find(node => node.innerText.includes('发布跟进样例'))
      return form?.innerText.includes('当前版本已审批') === true
        && form.innerText.includes('更新本群审批') && form.innerText.includes('撤销本群审批')
    })
    assert.deepEqual(disclosureWrites, [{
      state: 'approved', expectedVersion: null, contentVersion: sharedItem.contentVersion,
      summary: '发布完成后回报验证结果',
    }])

    const approvedRead = await fixture.request(discloserSession, 'GET', disclosuresPath)
    assert.equal(approvedRead.status, 200, approvedRead.text)
    assert.deepEqual(approvedRead.body.items[0].disclosures, [{
      conversationId: group.id,
      state: 'approved',
      contentVersion: sharedItem.contentVersion,
      summary: '发布完成后回报验证结果',
      approvedBy: discloserId,
      updatedAt: new Date(now).toISOString(),
      version: 1,
    }])
    const approvedQuery = access.conversationQueries.resolve(groupEvent)
    assert.equal(approvedQuery.text, '发布完成后回报验证结果')
    assert.doesNotMatch(approvedQuery.text, /发布跟进样例|核对发布结果|仅所有者可见事项/u)

    await evaluate(title => {
      const form = [...document.querySelectorAll('[data-form="group-disclosure"]')]
        .find(node => node.innerText.includes(title))
      const button = [...(form?.querySelectorAll('button') ?? [])]
        .find(node => node.innerText.trim() === '撤销本群审批')
      button?.click()
      return Boolean(button)
    }, '发布跟进样例')
    await waitFor('撤销后页面不再显示当前版本已审批', () => {
      const form = [...document.querySelectorAll('[data-form="group-disclosure"]')]
        .find(node => node.innerText.includes('发布跟进样例'))
      return Boolean(form) && !form.innerText.includes('当前版本已审批')
        && form.innerText.includes('审批本群摘要')
    })
    const revokedRead = await fixture.request(discloserSession, 'GET', disclosuresPath)
    assert.equal(revokedRead.status, 200, revokedRead.text)
    assert.equal(revokedRead.body.items[0].disclosures[0].state, 'revoked')
    assert.equal(revokedRead.body.items[0].disclosures[0].version, 2)
    assert.equal(access.conversationQueries.resolve(groupEvent).text, pendingQuery.text)
    assert.deepEqual(disclosureWrites, [
      { state: 'approved', expectedVersion: null, contentVersion: sharedItem.contentVersion,
        summary: '发布完成后回报验证结果' },
      { state: 'revoked', expectedVersion: 1 },
    ])
  } finally {
    try { await browser?.close() } finally { await app.close() }
  }
})
