import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createAccessServices } from '../server/access/index.mjs'
import { hashPassword } from '../server/access/password.mjs'
import { createLocalAccount } from '../server/local/accounts.mjs'
import { createSystemInterface } from '../server/local/system-interface.mjs'
import { createLocalHttp } from '../server/local/http.mjs'
import { openDataDirectory } from '../server/local/directory.mjs'
import { initializeInstance } from '../server/storage/initialize.mjs'
import { readBackupManifest } from '../server/storage/backup-manifest.mjs'
import { migrateDatabase } from '../server/storage/migrate.mjs'
import { readRestoreIsolation } from '../server/storage/restore-isolation.mjs'
import { openSQLite } from '../server/storage/sqlite.mjs'
import { sha256File } from '../server/storage/migrate.mjs'
import { workspacePermissions } from '../server/access/permissions.mjs'

const port = 43817
const authority = `127.0.0.1:${port}`
const origin = `http://${authority}`
const ownerPassword = 'system-backup-owner-test-password'
const ordinaryPassword = 'system-backup-ordinary-test-password'

function headersFor(session, extra = {}, { csrf = true } = {}) {
  return {
    host: authority,
    origin,
    ...(session ? {
      cookie: session.cookie,
      ...(csrf ? { 'x-workbench-csrf': session.csrfToken } : {}),
    } : {}),
    ...extra,
  }
}

async function request(app, method, url, { session, body, payload, headers, csrf = true } = {}) {
  const requestHeaders = headersFor(session, {
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    ...headers,
  }, { csrf })
  return app.inject({
    method,
    url,
    headers: requestHeaders,
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    ...(payload === undefined ? {} : { payload }),
  })
}

async function login(app, username, password) {
  const response = await request(app, 'POST', '/api/v1/session', {
    body: { username, password },
  })
  assert.equal(response.statusCode, 200, response.body)
  const cookieHeader = response.headers['set-cookie']
  assert.ok(cookieHeader)
  const setCookie = Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader
  return {
    cookie: setCookie.split(';', 1)[0],
    csrfToken: response.json().csrfToken,
  }
}

function assertProblem(response, statusCode, code) {
  assert.equal(response.statusCode, statusCode, response.body)
  assert.equal(response.json().code, code, response.body)
}

async function createInstance(root, label) {
  const directory = openDataDirectory(path.join(root, label))
  const db = openSQLite(directory.databasePath)
  await migrateDatabase(db, directory)
  const username = `system-backup-${label}-${randomUUID().slice(0, 8)}`
  const owner = initializeInstance(db, {
    username,
    passwordHash: hashPassword(ownerPassword),
    workspaceName: `${label} 备份测试工作区`,
  })
  const access = createAccessServices(db)
  const app = createLocalHttp({
    port,
    files: [],
    databaseReady: () => db.isOpen,
    getAccess: () => access,
  })
  createSystemInterface({ db, directory }).register(app, () => access)
  await app.ready()
  const ownerSession = await login(app, username, ownerPassword)
  return { access, app, db, directory, owner, ownerSession, username }
}

test('P5-08 system backup owner access, portable round trip and isolated restore replay', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-system-backups-'))
  const instances = []
  t.after(async () => {
    for (const instance of instances) await instance.app.close().catch(() => {})
    for (const instance of instances) {
      if (instance.db.isOpen) instance.db.close()
      instance.directory.close()
    }
    await rm(root, { recursive: true, force: true })
  })

  const source = await createInstance(root, 'source')
  instances.push(source)
  const revocationAdmin = createLocalAccount(source.db, {
    username: `system-backup-admin-${randomUUID().slice(0, 8)}`,
    passwordHash: hashPassword(ordinaryPassword),
    now: () => Date.now() + 1000,
  })
  source.access.workspaces.putMember(source.owner.userId, source.owner.workspaceId, revocationAdmin.userId, {
    expectedVersion: null,
    role: 'admin',
    status: 'active',
    permissions: workspacePermissions,
  })
  const destination = await createInstance(root, 'destination')
  instances.push(destination)

  const ordinaryUsername = `system-backup-ordinary-${randomUUID().slice(0, 8)}`
  createLocalAccount(source.db, {
    username: ordinaryUsername,
    passwordHash: hashPassword(ordinaryPassword),
  })
  const ordinarySession = await login(source.app, ordinaryUsername, ordinaryPassword)
  const ordinarySettings = await request(source.app, 'GET', '/api/v1/system/settings', { session: ordinarySession })
  assert.equal(ordinarySettings.statusCode, 200, ordinarySettings.body)
  assert.equal(ordinarySettings.json().canMaintainSystem, false)
  assert.deepEqual(ordinarySettings.json().snapshots, [])

  assertProblem(await request(source.app, 'POST', '/api/v1/system/backups', {
    session: source.ownerSession,
    body: { name: '缺少 CSRF' },
    headers: { 'idempotency-key': randomUUID() },
    csrf: false,
  }), 403, 'CSRF_FAILED')
  assertProblem(await request(source.app, 'POST', '/api/v1/system/backups', {
    session: ordinarySession,
    body: { name: '普通账号不可创建' },
    headers: { 'idempotency-key': randomUUID() },
  }), 403, 'FORBIDDEN')

  for (let index = 0; index < 8; index++) {
    source.access.messages.submit(source.owner.userId, source.owner.workspaceId, randomUUID(), {
      text: `${index}:` + 'x'.repeat(16_000),
    })
  }

  const created = await request(source.app, 'POST', '/api/v1/system/backups', {
    session: source.ownerSession,
    body: { name: '跨实例可导入备份' },
    headers: { 'idempotency-key': randomUUID() },
  })
  assert.equal(created.statusCode, 201, created.body)
  const createdSnapshot = created.json().snapshot
  assert.equal(createdSnapshot.name, '跨实例可导入备份')
  const snapshotPath = path.join(source.directory.backupsDir, createdSnapshot.id)
  const manifestBeforeRename = readBackupManifest(snapshotPath)
  assert.equal(manifestBeforeRename.name, createdSnapshot.name)
  const readName = source.db.prepare('SELECT name FROM managed_backup_names WHERE snapshot_id = ?')
  assert.equal(readName.get(createdSnapshot.id).name, createdSnapshot.name)

  // Simulate a verified snapshot created by a release before the names table.
  source.db.prepare('DELETE FROM managed_backup_names WHERE snapshot_id = ?').run(createdSnapshot.id)
  const legacySettings = await request(source.app, 'GET', '/api/v1/system/settings', { session: source.ownerSession })
  assert.equal(legacySettings.statusCode, 200, legacySettings.body)
  assert.equal(legacySettings.json().snapshots.find(entry => entry.id === createdSnapshot.id).name, createdSnapshot.name)
  assert.equal(readName.get(createdSnapshot.id).name, createdSnapshot.name)

  const renamed = await request(source.app, 'PATCH', `/api/v1/system/backups/${createdSnapshot.id}`, {
    session: source.ownerSession,
    body: { name: '改名后仍是同一快照' },
  })
  assert.equal(renamed.statusCode, 200, renamed.body)
  assert.equal(renamed.json().snapshot.id, createdSnapshot.id)
  const storedName = readName.get(createdSnapshot.id)
  assert.equal(storedName.name, '改名后仍是同一快照')
  const manifestAfterRename = readBackupManifest(snapshotPath)
  assert.deepEqual(manifestAfterRename, manifestBeforeRename)
  const refreshed = await request(source.app, 'GET', '/api/v1/system/settings', { session: source.ownerSession })
  assert.equal(refreshed.statusCode, 200, refreshed.body)
  assert.equal(refreshed.json().snapshots.find(entry => entry.id === createdSnapshot.id).name, storedName.name)

  const download = await request(source.app, 'GET',
    `/api/v1/system/backups/${createdSnapshot.id}/download`, { session: source.ownerSession })
  assert.equal(download.statusCode, 200, download.body)
  assert.equal(download.headers['content-type'], 'application/vnd.message-workbench.backup')
  const archive = Buffer.from(download.rawPayload)
  assert.ok(archive.length > 64 * 1024, `expected a portable package above 64 KiB, received ${archive.length}`)

  const imported = await request(destination.app, 'POST', '/api/v1/system/backups/import', {
    session: destination.ownerSession,
    payload: archive,
    headers: { 'content-type': 'application/vnd.message-workbench.backup' },
  })
  assert.equal(imported.statusCode, 201, imported.body)
  assert.equal(imported.json().alreadyPresent, false)
  assert.equal(imported.json().snapshot.id, createdSnapshot.id)
  assert.equal(imported.json().snapshot.name, '改名后仍是同一快照')

  const importedAgain = await request(destination.app, 'POST', '/api/v1/system/backups/import', {
    session: destination.ownerSession,
    payload: archive,
    headers: { 'content-type': 'application/vnd.message-workbench.backup' },
  })
  assert.equal(importedAgain.statusCode, 200, importedAgain.body)
  assert.equal(importedAgain.json().alreadyPresent, true)
  assert.equal(importedAgain.json().snapshot.id, imported.json().snapshot.id)

  source.access.messages.submit(source.owner.userId, source.owner.workspaceId, randomUUID(), {
    text: 'This message was created after the backup and must remain in the formal source.',
  })

  const restoreKey = randomUUID()
  const restorePath = '/api/v1/system/restores'
  const restoreRequest = () => request(destination.app, 'POST', restorePath, {
    session: destination.ownerSession,
    body: { snapshotId: createdSnapshot.id },
    headers: { 'idempotency-key': restoreKey },
  })
  const restored = await restoreRequest()
  assert.equal(restored.statusCode, 201, restored.body)
  const restoreResult = restored.json()
  assert.equal(restoreResult.snapshotId, createdSnapshot.id)
  assert.ok(restoreResult.recoveryPath)
  const replayed = await restoreRequest()
  assert.equal(replayed.statusCode, 200, replayed.body)
  assert.equal(replayed.json().recoveryPath, restoreResult.recoveryPath)
  assert.equal(replayed.json().recoveryId, restoreResult.recoveryId)

  const recoveryRootPath = `/api/v1/system/recovery-views/${restoreResult.recoveryId}`
  assertProblem(await request(destination.app, 'GET', `${recoveryRootPath}/workspaces`), 401, 'LOGIN_REQUIRED')
  const importedRecoveryRoot = await request(destination.app, 'GET', recoveryRootPath, {
    session: destination.ownerSession,
  })
  assert.equal(importedRecoveryRoot.statusCode, 200, importedRecoveryRoot.body)
  assert.equal(importedRecoveryRoot.json().name, '改名后仍是同一快照')
  const importedRecoveryWorkspaces = await request(destination.app, 'GET', `${recoveryRootPath}/workspaces?limit=20`, {
    session: destination.ownerSession,
  })
  assert.equal(importedRecoveryWorkspaces.statusCode, 200, importedRecoveryWorkspaces.body)
  assert.deepEqual(importedRecoveryWorkspaces.json().items, [])

  const destinationAgain = await login(destination.app, destination.username, ownerPassword)
  assertProblem(await request(destination.app, 'GET', recoveryRootPath, { session: destinationAgain }), 404, 'NOT_FOUND')
  assertProblem(await request(destination.app, 'POST', `${recoveryRootPath}/workspaces/${source.owner.workspaceId}/messages`, {
    session: destination.ownerSession,
    body: { text: 'Writing to a recovery view is not supported.' },
  }), 404, 'NOT_FOUND')

  const sameInstanceRestoreKey = randomUUID()
  const sameInstanceRestore = async () => request(source.app, 'POST', restorePath, {
    session: source.ownerSession,
    body: { snapshotId: createdSnapshot.id },
    headers: { 'idempotency-key': sameInstanceRestoreKey },
  })
  const sourceRestored = await sameInstanceRestore()
  assert.equal(sourceRestored.statusCode, 201, sourceRestored.body)
  const sourceRecovery = sourceRestored.json()
  const sourceRecoveryRoot = `/api/v1/system/recovery-views/${sourceRecovery.recoveryId}`
  const sourceCopyInfo = await request(source.app, 'GET', sourceRecoveryRoot, { session: source.ownerSession })
  assert.equal(sourceCopyInfo.statusCode, 200, sourceCopyInfo.body)
  assert.equal(sourceCopyInfo.json().name, '改名后仍是同一快照')
  const sourceWorkspaces = await request(source.app, 'GET', `${sourceRecoveryRoot}/workspaces?limit=20`, {
    session: source.ownerSession,
  })
  assert.equal(sourceWorkspaces.statusCode, 200, sourceWorkspaces.body)
  assert.equal(sourceWorkspaces.json().items.length, 1)
  assert.equal(sourceWorkspaces.json().items[0].id, source.owner.workspaceId)
  const sourceMessagesPath = `${sourceRecoveryRoot}/workspaces/${source.owner.workspaceId}/messages?limit=20`
  const sourceMessages = await request(source.app, 'GET', sourceMessagesPath, { session: source.ownerSession })
  assert.equal(sourceMessages.statusCode, 200, sourceMessages.body)
  assert.equal(sourceMessages.json().items.length, 8)
  const restoredMessage = sourceMessages.json().items.at(-1)
  const sourceMessageDetail = await request(source.app, 'GET',
    `${sourceRecoveryRoot}/workspaces/${source.owner.workspaceId}/messages/${restoredMessage.id}`,
    { session: source.ownerSession })
  assert.equal(sourceMessageDetail.statusCode, 200, sourceMessageDetail.body)
  assert.ok(sourceMessageDetail.json().text)
  const sourceOverview = await request(source.app, 'GET',
    `${sourceRecoveryRoot}/workspaces/${source.owner.workspaceId}/inbox-overview`, { session: source.ownerSession })
  assert.equal(sourceOverview.statusCode, 200, sourceOverview.body)
  assert.equal(sourceOverview.json().totalMessages, 8)
  const sourceReadHash = await sha256File(path.join(sourceRecovery.recoveryPath, 'workbench.sqlite'))
  const sourceHistory = await request(source.app, 'GET',
    `${sourceRecoveryRoot}/workspaces/${source.owner.workspaceId}/messages/${restoredMessage.id}/history?limit=20`,
    { session: source.ownerSession })
  assert.equal(sourceHistory.statusCode, 200, sourceHistory.body)
  assert.equal(await sha256File(path.join(sourceRecovery.recoveryPath, 'workbench.sqlite')), sourceReadHash)
  const sourceRestoredReplay = await sameInstanceRestore()
  assert.equal(sourceRestoredReplay.statusCode, 200, sourceRestoredReplay.body)
  assert.equal(sourceRestoredReplay.json().recoveryId, sourceRecovery.recoveryId)
  assertProblem(await request(source.app, 'GET', sourceRecoveryRoot, { session: await login(source.app, source.username, ownerPassword) }),
    404, 'NOT_FOUND')
  const ownerMembershipVersion = source.db.prepare(
    'SELECT version FROM memberships WHERE user_id = ? AND workspace_id = ?',
  ).get(source.owner.userId, source.owner.workspaceId).version
  source.access.workspaces.putMember(revocationAdmin.userId, source.owner.workspaceId, source.owner.userId, {
    expectedVersion: ownerMembershipVersion,
    role: 'admin',
    status: 'disabled',
    permissions: [],
  })
  const revokedWorkspaces = await request(source.app, 'GET', `${sourceRecoveryRoot}/workspaces?limit=20`, {
    session: source.ownerSession,
  })
  assert.equal(revokedWorkspaces.statusCode, 200, revokedWorkspaces.body)
  assert.deepEqual(revokedWorkspaces.json().items, [])
  assertProblem(await request(source.app, 'GET', sourceMessagesPath, { session: source.ownerSession }), 404, 'NOT_FOUND')

  assert.equal(readRestoreIsolation(source.db), null)
  assert.equal(readRestoreIsolation(destination.db), null)
  assert.equal(source.db.prepare('SELECT COUNT(*) AS count FROM raw_messages').get().count, 9)
  assert.equal(destination.db.prepare('SELECT COUNT(*) AS count FROM raw_messages').get().count, 0)
  const recoveredDb = openSQLite(path.join(restoreResult.recoveryPath, 'workbench.sqlite'))
  try {
    const isolation = readRestoreIsolation(recoveredDb)
    assert.equal(isolation.snapshotId, createdSnapshot.id)
    assert.equal(recoveredDb.prepare('SELECT COUNT(*) AS count FROM raw_messages').get().count, 8)
  } finally {
    recoveredDb.close()
  }
})
