import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ApiError } from '../server/access/problem.mjs'
import { createAccessStore } from '../server/access/store.mjs'
import { createConnectionService } from '../server/access/connections.mjs'
import { createConversationService } from '../server/access/conversations.mjs'
import { createWorkspaceService } from '../server/access/workspaces.mjs'
import { initializeInstance } from '../server/storage/initialize.mjs'
import { migrateDatabase } from '../server/storage/migrate.mjs'
import { openSQLite } from '../server/storage/sqlite.mjs'

const verifiedCapabilities = {
  intake: 'available',
  query: 'conditional',
  reply: 'available',
  group: 'unavailable',
  media: 'unavailable',
  proactive: 'unavailable',
}

async function openConnectionStore(t, { bridgeConfigured = false } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-connections-'))
  const databasePath = path.join(directory, 'workbench.sqlite')
  let db = openSQLite(databasePath)
  await migrateDatabase(db, { backupsDir: path.join(directory, 'backups') })
  const owner = initializeInstance(db, {
    username: 'connections-owner',
    passwordHash: 'test-only-placeholder',
    workspaceName: '连接测试工作区 A',
  })
  const store = createAccessStore(db)
  const workspaces = createWorkspaceService(db, store)
  const dependencies = { ...store, requireMember: workspaces.requireMember }
  const conversations = createConversationService(db, dependencies)
  const connections = createConnectionService(db, {
    ...dependencies,
    recordVerifiedReferences: conversations.recordVerifiedReferences,
    isBridgeConfigured: () => bridgeConfigured,
  })

  t.after(async () => {
    if (db?.isOpen) db.close()
    await rm(directory, { recursive: true, force: true })
  })

  return {
    db,
    owner,
    workspaces,
    conversations,
    connections,
    async createSecondWorkspace() {
      const { view } = workspaces.create(owner.userId, randomUUID(), {
        name: '连接测试工作区 B',
      })
      return view
    },
    createMember(workspaceId, username, permissions = []) {
      const userId = randomUUID()
      db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
        .run(userId, username, 'test-only-placeholder', Date.now())
      workspaces.putMember(owner.userId, workspaceId, userId, {
        expectedVersion: null,
        role: 'member',
        status: 'active',
        permissions,
      })
      return userId
    },
  }
}

function assertApiError(run, statusCode, code) {
  assert.throws(run, error => error instanceof ApiError
    && error.statusCode === statusCode
    && error.code === code)
}

function auditCount(db) {
  return db.prepare('SELECT count(*) AS count FROM audit_events').get().count
}

function connectionCount(db) {
  return db.prepare('SELECT count(*) AS count FROM connections').get().count
}

test('连接绑定保持不可变，跨工作区账号冲突且重复验证不产生版本或审计变化', async t => {
  const store = await openConnectionStore(t)
  const workspaceA = store.owner.workspaceId
  const workspaceB = await store.createSecondWorkspace()
  const createA = store.connections.create(
    store.owner.userId, workspaceA, randomUUID(), { channel: 'wecom', label: '发布机器人' },
  )

  assert.equal(createA.replayed, false)
  assert.equal(createA.view.status, 'binding_pending')
  assert.equal(createA.view.authorizationVersion, 1)
  assert.deepEqual(createA.view.capabilities, {
    intake: 'unverified',
    query: 'unverified',
    reply: 'unverified',
    group: 'unverified',
    media: 'unverified',
    proactive: 'unverified',
  })
  assert.equal(Object.hasOwn(createA.view, 'providerAccountId'), false)

  const binding = {
    authorizationVersion: createA.view.authorizationVersion,
    providerAccountId: 'corp-account-01',
    capabilities: verifiedCapabilities,
  }
  const firstVerification = store.connections.recordVerifiedBinding(createA.view.id, binding)
  assert.equal(firstVerification.status, 'disabled')
  assert.equal(firstVerification.version, createA.view.version + 1)
  assert.equal(firstVerification.authorizationVersion, createA.view.authorizationVersion)
  assert.deepEqual(firstVerification.capabilities, verifiedCapabilities)

  const auditCountAfterVerification = auditCount(store.db)
  const repeatedVerification = store.connections.recordVerifiedBinding(createA.view.id, binding)
  assert.deepEqual(repeatedVerification, firstVerification)
  assert.equal(auditCount(store.db), auditCountAfterVerification)

  assertApiError(() => store.connections.recordVerifiedBinding(createA.view.id, {
    ...binding,
    providerAccountId: 'replacement-account',
  }), 409, 'BINDING_CONFLICT')

  const createB = store.connections.create(
    store.owner.userId, workspaceB.id, randomUUID(), { channel: 'wecom', label: '另一个发布机器人' },
  )
  assertApiError(() => store.connections.recordVerifiedBinding(createB.view.id, binding), 409, 'BINDING_CONFLICT')
  assert.equal(connectionCount(store.db), 2)
  assert.equal(store.connections.list(store.owner.userId, workspaceB.id, {}).items[0].status, 'binding_pending')
})

test('连接权限与工作区隐藏规则生效，停用后旧授权版本绑定被拒绝且新绑定仍须显式启用', async t => {
  const store = await openConnectionStore(t, { bridgeConfigured: true })
  const workspaceA = store.owner.workspaceId
  const workspaceB = await store.createSecondWorkspace()
  const memberA = store.createMember(workspaceA, 'connections-member-a')
  const memberB = store.createMember(workspaceB.id, 'connections-member-b')
  const connectionA = store.connections.create(
    store.owner.userId, workspaceA, randomUUID(), { channel: 'wechat', label: '个人私聊' },
  ).view
  const connectionB = store.connections.create(
    store.owner.userId, workspaceB.id, randomUUID(), { channel: 'wechat', label: '另一个个人私聊' },
  ).view

  assertApiError(() => store.connections.create(
    memberA, workspaceA, randomUUID(), { channel: 'wecom', label: '越权创建' },
  ), 403, 'FORBIDDEN')
  assertApiError(() => store.connections.change(memberA, workspaceA, connectionA.id, {
    expectedVersion: connectionA.version,
    action: 'disable',
  }), 403, 'FORBIDDEN')
  assertApiError(() => store.connections.change(memberA, workspaceA, connectionB.id, {
    expectedVersion: connectionB.version,
    action: 'disable',
  }), 404, 'NOT_FOUND')
  assertApiError(() => store.connections.change(memberB, workspaceA, connectionA.id, {
    expectedVersion: connectionA.version,
    action: 'disable',
  }), 404, 'NOT_FOUND')

  const disabled = store.connections.change(store.owner.userId, workspaceA, connectionA.id, {
    expectedVersion: connectionA.version,
    action: 'disable',
  })
  assert.equal(disabled.statusCode, 200)
  assert.equal(disabled.view.status, 'disabled')
  assert.equal(disabled.view.authorizationVersion, connectionA.authorizationVersion + 1)

  const report = {
    providerAccountId: 'late-account',
    gatewayVersion: 'gateway-test-1',
    pluginVersion: 'plugin-test-1',
    observedState: 'online',
    capabilities: verifiedCapabilities,
    conversations: [{
      providerConversationId: 'direct-room-01',
      type: 'direct',
      displayName: '验收私聊',
      verifiedAt: new Date().toISOString(),
    }],
    senders: [{
      providerSenderId: 'sender-01',
      displayName: '验收发送者',
      verifiedAt: new Date().toISOString(),
    }],
  }
  assertApiError(() => store.connections.reportGatewayState(connectionA.id, {
    ...report,
    authorizationVersion: connectionA.authorizationVersion,
  }), 409, 'AUTHORIZATION_CHANGED')

  const firstBinding = store.connections.reportGatewayState(connectionA.id, {
    ...report,
    authorizationVersion: disabled.view.authorizationVersion,
  })
  assert.equal(firstBinding.status, 'disabled')
  assert.equal(firstBinding.authorizationVersion, disabled.view.authorizationVersion)

  const conversation = store.conversations.listConversations(
    store.owner.userId, workspaceA, connectionA.id, {},
  ).items[0]
  store.conversations.putConversation(store.owner.userId, workspaceA, connectionA.id, conversation.id, {
    expectedVersion: conversation.version,
    allowIntake: true,
    allowQuery: false,
    allowReply: false,
  })
  const sender = store.conversations.listSenders(store.owner.userId, workspaceA, connectionA.id, {}).items[0]
  store.conversations.putSender(store.owner.userId, workspaceA, connectionA.id, sender.senderRef, {
    expectedVersion: sender.version,
    memberUserId: store.owner.userId,
  })

  const readyToEnable = store.connections.list(store.owner.userId, workspaceA, {}).items
    .find(connection => connection.id === connectionA.id)
  assert.equal(readyToEnable.status, 'disabled')
  const enabled = store.connections.change(store.owner.userId, workspaceA, connectionA.id, {
    expectedVersion: readyToEnable.version,
    action: 'enable',
  })
  assert.equal(enabled.statusCode, 200)
  assert.equal(enabled.view.status, 'enabled')
})

test('未绑定撤销本地结束，已绑定撤销等待网关且旧回调不能恢复连接', async t => {
  const store = await openConnectionStore(t)
  const workspaceId = store.owner.workspaceId
  const pending = store.connections.create(
    store.owner.userId, workspaceId, randomUUID(), { channel: 'wecom', label: '等待绑定' },
  ).view

  const localRevoke = store.connections.change(store.owner.userId, workspaceId, pending.id, {
    expectedVersion: pending.version,
    action: 'revoke',
  })
  assert.equal(localRevoke.statusCode, 200)
  assert.equal(localRevoke.view.status, 'revoked')
  assert.equal(localRevoke.view.authorizationVersion, pending.authorizationVersion + 1)
  assert.equal(Object.hasOwn(localRevoke.view, 'operationId'), false)
  assertApiError(() => store.connections.recordVerifiedBinding(pending.id, {
    authorizationVersion: pending.authorizationVersion + 1,
    providerAccountId: 'late-account',
    capabilities: verifiedCapabilities,
  }), 409, 'AUTHORIZATION_CHANGED')
  assert.equal(store.connections.list(store.owner.userId, workspaceId, {}).items[0].status, 'revoked')

  const boundPending = store.connections.create(
    store.owner.userId, workspaceId, randomUUID(), { channel: 'wechat', label: '已绑定私聊' },
  ).view
  const bound = store.connections.recordVerifiedBinding(boundPending.id, {
    authorizationVersion: boundPending.authorizationVersion,
    providerAccountId: 'wechat-account-01',
    capabilities: verifiedCapabilities,
  })
  const revoke = store.connections.change(store.owner.userId, workspaceId, bound.id, {
    expectedVersion: bound.version,
    action: 'revoke',
  })
  assert.equal(revoke.statusCode, 202)
  assert.equal(revoke.view.status, 'revoking')
  assert.ok(revoke.view.operationId)
  assert.equal(revoke.view.authorizationVersion, bound.authorizationVersion + 1)

  const repeatedRevoke = store.connections.change(store.owner.userId, workspaceId, bound.id, {
    expectedVersion: revoke.view.version,
    action: 'revoke',
  })
  assert.equal(repeatedRevoke.statusCode, 202)
  assert.deepEqual(repeatedRevoke.view, revoke.view)

  assertApiError(() => store.connections.recordVerifiedBinding(bound.id, {
    authorizationVersion: revoke.view.authorizationVersion,
    providerAccountId: 'wechat-account-01',
    capabilities: verifiedCapabilities,
  }), 409, 'AUTHORIZATION_CHANGED')
})

test('企微撤回可持久记录保留本机配置并在签名状态中返回', async t => {
  const store = await openConnectionStore(t)
  const workspaceId = store.owner.workspaceId
  const pending = store.connections.create(store.owner.userId, workspaceId, randomUUID(), {
    channel: 'wecom', label: '保留配置的测试机器人',
  }).view
  assert.equal(Object.hasOwn(pending, 'retainLocalConfiguration'), false)
  assert.equal(Object.hasOwn(store.connections.getGatewayState(pending.id), 'retainLocalConfiguration'), false)
  assertApiError(() => store.connections.change(store.owner.userId, workspaceId, pending.id, {
    expectedVersion: pending.version,
    action: 'revoke',
    retainLocalConfiguration: true,
  }), 409, 'BINDING_CONFLICT')
  const bound = store.connections.recordVerifiedBinding(pending.id, {
    authorizationVersion: pending.authorizationVersion,
    providerAccountId: 'corp-account-retained',
    capabilities: verifiedCapabilities,
  })

  store.db.prepare(`INSERT INTO wecom_bindings (
    connection_id, workspace_id, anchor_connection_id, revision, requested_by, phase, created_at, updated_at
  ) VALUES (?, ?, ?, 1, ?, 'awaiting_bridge', ?, ?)`)
    .run(bound.id, workspaceId, bound.id, store.owner.userId, Date.now(), Date.now())
  assertApiError(() => store.connections.change(store.owner.userId, workspaceId, bound.id, {
    expectedVersion: bound.version,
    action: 'revoke',
    retainLocalConfiguration: true,
  }), 409, 'BINDING_CONFLICT')
  store.db.prepare('DELETE FROM wecom_bindings WHERE connection_id = ?').run(bound.id)

  const revoked = store.connections.change(store.owner.userId, workspaceId, bound.id, {
    expectedVersion: bound.version,
    action: 'revoke',
    retainLocalConfiguration: true,
  })
  assert.equal(revoked.statusCode, 202)
  assert.equal(revoked.view.status, 'revoking')
  assert.equal(revoked.view.retainLocalConfiguration, true)
  assert.equal(store.db.prepare('SELECT retain_local_configuration FROM connections WHERE id = ?')
    .get(bound.id).retain_local_configuration, 1)
  assert.deepEqual(store.connections.getGatewayState(bound.id), {
    connectionId: bound.id,
    status: 'revoking',
    authorizationVersion: bound.authorizationVersion + 1,
    retainLocalConfiguration: true,
  })

  const confirmed = store.connections.reportGatewayState(bound.id, {
    authorizationVersion: revoked.view.authorizationVersion,
    providerAccountId: 'corp-account-retained',
    gatewayVersion: 'test-gateway',
    pluginVersion: 'test-plugin',
    observedState: 'revocation_confirmed',
    capabilities: {},
  })
  assert.equal(confirmed.status, 'revoked')
  assert.equal(confirmed.retainLocalConfiguration, true)
  assert.equal(store.connections.getGatewayState(bound.id).retainLocalConfiguration, true)
  const completedView = store.connections.list(store.owner.userId, workspaceId, {}).items
    .find(connection => connection.id === bound.id)

  assertApiError(() => store.connections.change(store.owner.userId, workspaceId, bound.id, {
    expectedVersion: completedView.version,
    action: 'revoke',
    retainLocalConfiguration: false,
  }), 409, 'BINDING_CONFLICT')

  const wechatPending = store.connections.create(store.owner.userId, workspaceId, randomUUID(), {
    channel: 'wechat', label: '个人微信测试账号',
  }).view
  const wechat = store.connections.recordVerifiedBinding(wechatPending.id, {
    authorizationVersion: wechatPending.authorizationVersion,
    providerAccountId: 'wechat-account-retained',
    capabilities: verifiedCapabilities,
  })
  assertApiError(() => store.connections.change(store.owner.userId, workspaceId, wechat.id, {
    expectedVersion: wechat.version,
    action: 'revoke',
    retainLocalConfiguration: false,
  }), 422, 'INVALID_INPUT')
})

test('标签、provider ID及能力快照拒绝 NUL 或显式 null', async t => {
  const store = await openConnectionStore(t)
  const workspaceId = store.owner.workspaceId

  assertApiError(() => store.connections.create(
    store.owner.userId, workspaceId, randomUUID(), { channel: 'wecom', label: 'bad\0label' },
  ), 422, 'INVALID_INPUT')

  const connection = store.connections.create(
    store.owner.userId, workspaceId, randomUUID(), { channel: 'wecom', label: 'NUL 检查' },
  ).view
  assertApiError(() => store.connections.recordVerifiedBinding(connection.id, {
    authorizationVersion: connection.authorizationVersion,
    providerAccountId: 'bad\0account',
    capabilities: verifiedCapabilities,
  }), 422, 'INVALID_INPUT')
  assertApiError(() => store.connections.recordVerifiedBinding(connection.id, {
    authorizationVersion: connection.authorizationVersion,
    providerAccountId: 'valid-account',
    capabilities: { ...verifiedCapabilities, intake: null },
  }), 422, 'INVALID_INPUT')
})
