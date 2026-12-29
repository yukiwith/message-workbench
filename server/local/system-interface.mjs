import { randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ApiError, forbidden, notFound } from '../access/problem.mjs'
import { choice, object, pageQuery, params as pathParams, text } from '../access/route-schemas.mjs'
import { appVersion, backupDatabaseName, backupManifestName, isBackupId, verifyBackup } from '../storage/backup-manifest.mjs'
import { backupDatabase } from '../storage/database-backup.mjs'
import { restoreDatabase } from '../storage/database-restore.mjs'
import { MaintenanceError, inspectMigrations, schemaMigrations } from '../storage/migrate.mjs'
import { backupPackageMediaType, downloadBackupPackage, importBackupPackage } from './backup-package.mjs'
import { StartupError } from './directory.mjs'
import { createRecoveryViews } from './recovery-view.mjs'

const prefix = '/api/v1/system'
const noQuery = object({})
const backupId = { type: 'string', pattern: '^snapshot-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' }
const backupParams = object({ snapshotId: backupId }, ['snapshotId'])
const nameBody = object({ name: text(1, 80) }, ['name'])
const replayLifetimeMs = 10 * 60 * 1000
const replayCapacity = 256

function readyAccess(getAccess) {
  const access = getAccess()
  if (!access) throw new ApiError(503, 'MAINTENANCE', '请在启动终端检查本机数据库状态。', { retryable: true })
  return access
}

function bootstrapOwnerId(db) {
  const owners = db.prepare(
    'SELECT u.id FROM users u JOIN workbench_instance i ON i.created_at = u.created_at '
    + "WHERE i.singleton = 1 AND u.status = 'active' AND u.can_create_workspaces = 1",
  ).all()
  return owners.length === 1 ? owners[0].id : null
}

function managedDirectory(dataDirectory) {
  return dataDirectory.backupsDir ?? join(dataDirectory.directory, 'backups')
}

function readManagedDirectory(dataDirectory) {
  const path = managedDirectory(dataDirectory)
  const details = lstatSync(path, { throwIfNoEntry: false })
  if (!details) return null
  if (!details.isDirectory()) {
    throw new ApiError(503, 'BACKUP_DIRECTORY_UNAVAILABLE', '本机受管备份目录不可用。', { retryable: true })
  }
  return path
}

function validName(value) {
  if (typeof value !== 'string') return false
  const name = value.trim()
  return Boolean(name) && [...name].length <= 80 && name.isWellFormed() && !/\p{Cc}/u.test(name)
}

function backupName(value) {
  if (!validName(value)) {
    throw new ApiError(422, 'INVALID_BACKUP_NAME', '备份名称须为 1 至 80 个字符。')
  }
  return value.trim()
}

function snapshotSummary(verified) {
  const { manifest } = verified
  return {
    id: manifest.snapshotId,
    name: validName(manifest.name) ? manifest.name.trim() : '本机备份 ' + manifest.snapshotId.slice(9, 17),
    createdAt: manifest.createdAt,
    appVersion: manifest.appVersion,
    schemaVersion: manifest.schemaVersion,
    integrity: manifest.integrity,
    foreignKeys: manifest.foreignKeys,
    bytes: verified.size,
    counts: verified.counts,
  }
}

async function readManagedSnapshot(db, backupsDirectory, id) {
  const path = join(backupsDirectory, id)
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return null
    const entries = readdirSync(path, { withFileTypes: true })
    if (entries.length !== 2 || !entries.every(entry => entry.isFile()
        && (entry.name === backupManifestName || entry.name === backupDatabaseName))) return null
    const verified = await verifyBackup(path)
    const instance = db.prepare('SELECT id FROM workbench_instance WHERE singleton = 1').get()
    const importedAt = verified.manifest.importedAt
    const imported = typeof importedAt === 'string' && Number.isFinite(Date.parse(importedAt))
    if (verified.manifest.snapshotId !== id || (!imported && verified.manifest.instanceId !== instance?.id)) return null
    return { ...verified, path }
  } catch (error) {
    if (error instanceof MaintenanceError || ['ENOENT', 'ENOTDIR'].includes(error.code)) return null
    throw error
  }
}

async function listManagedSnapshots(db, dataDirectory) {
  const directory = readManagedDirectory(dataDirectory)
  if (!directory) return []
  const entries = readdirSync(directory, { withFileTypes: true })
  const snapshots = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !isBackupId(entry.name)) continue
    const verified = await readManagedSnapshot(db, directory, entry.name)
    if (verified) snapshots.push(snapshotSummary(verified))
  }
  return snapshots.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))
}

async function findManagedSnapshot(db, dataDirectory, id) {
  const directory = readManagedDirectory(dataDirectory)
  const snapshot = directory && await readManagedSnapshot(db, directory, id)
  if (!snapshot) throw notFound()
  return snapshot
}

function writeBackupName(verified, name) {
  const manifest = { ...verified.manifest, name }
  const target = join(verified.path, backupManifestName)
  const temporary = join(dirname(verified.path), '.manifest-' + randomUUID() + '.tmp')
  try {
    writeFileSync(temporary, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temporary, target)
  } finally {
    rmSync(temporary, { force: true })
  }
  return snapshotSummary({ ...verified, manifest })
}

function downloadDisposition(snapshot) {
  const portableName = '备份-' + snapshot.name.replace(/[<>:"/\\|?*]+/gu, '-').replace(/[. ]+$/u, '')
  const encoded = encodeURIComponent(portableName + '.mwbackup')
    .replace(/[!'()*]/gu, value => '%' + value.charCodeAt(0).toString(16).toUpperCase())
  return 'attachment; filename="' + snapshot.id + '.mwbackup"; filename*=UTF-8\'\'' + encoded
}

function recoveryTarget(dataDirectory) {
  return join(dirname(dataDirectory.directory), 'MessageWorkbench-Recovery-' + randomUUID())
}

function publicRestoreResult(result) {
  const { manifest } = result
  return {
    manifest: {
      snapshotId: manifest.snapshotId,
      createdAt: manifest.createdAt,
      schemaVersion: manifest.schemaVersion,
      integrity: manifest.integrity,
      foreignKeys: manifest.foreignKeys,
    },
    counts: result.counts,
    changes: result.changes,
  }
}

function mapOperationError(error, operation) {
  if (error instanceof ApiError) throw error
  if (error instanceof StartupError) {
    if (error.exitCode === 2) throw new ApiError(422, 'INVALID_OPERATION_TARGET', error.message)
    throw new ApiError(503, 'LOCAL_STORAGE_UNAVAILABLE', error.message, { retryable: true })
  }
  if (error instanceof MaintenanceError) {
    throw new ApiError(422, 'SNAPSHOT_INVALID', error.message)
  }
  if (['EACCES', 'EBUSY', 'EIO', 'ENOENT', 'ENOSPC', 'EPERM', 'EROFS'].includes(error.code)) {
    throw new ApiError(503, 'LOCAL_STORAGE_UNAVAILABLE', operation + '失败，请检查本机存储状态后重试。', { retryable: true })
  }
  throw error
}

export function createSystemInterface({ db, directory, now = Date.now } = {}) {
  if (!db || !directory?.directory) throw new TypeError('本机系统接口需要已打开的数据库和数据目录。')
  const recoveryViews = createRecoveryViews()
  const replays = new Map()
  let activeOperation = null

  async function withOperation(label, work) {
    if (activeOperation) {
      throw new ApiError(409, 'SYSTEM_OPERATION_BUSY', '本机' + activeOperation + '操作正在进行，请稍后重试。', { retryable: true })
    }
    activeOperation = label
    try {
      return await work()
    } catch (error) {
      mapOperationError(error, label)
    } finally {
      activeOperation = null
    }
  }

  async function replayable(request, label, signature, work) {
    const id = request.headers['idempotency-key']
    if (id === undefined) return { data: await withOperation(label, work), status: 201 }
    if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(id)) {
      throw new ApiError(422, 'INVALID_REQUEST_KEY', '操作请求编号无效。')
    }

    const timestamp = now()
    for (const [key, replay] of replays) {
      if (replay.expiresAt <= timestamp) replays.delete(key)
    }
    const key = request.systemSession.tokenHash + ':' + label + ':' + id.toLowerCase()
    const previous = replays.get(key)
    if (previous) {
      if (previous.signature !== signature) {
        throw new ApiError(409, 'REQUEST_KEY_CONFLICT', '同一操作编号对应的请求内容已变化。')
      }
      return { data: await previous.pending, status: 200 }
    }
    if (replays.size >= replayCapacity) replays.delete(replays.keys().next().value)

    const replay = { signature, pending: withOperation(label, work), expiresAt: Infinity }
    replays.set(key, replay)
    try {
      const data = await replay.pending
      replay.expiresAt = now() + replayLifetimeMs
      return { data, status: 201 }
    } catch (error) {
      replays.delete(key)
      throw error
    }
  }

  function route(app, getAccess, method, path, options, handler) {
    const { body, params, querystring = noQuery, upload = false, owner = true } = options
    const schema = { querystring, ...(body ? { body } : {}), ...(params ? { params } : {}) }
    app.route({
      method,
      url: prefix + path,
      schema,
      async onRequest(request) {
        const access = readyAccess(getAccess)
        request.systemSession = access.sessions.authenticate(request.headers.cookie, {
          csrfRequired: method !== 'GET',
          csrfToken: request.headers['x-workbench-csrf'],
        })
        if (owner && bootstrapOwnerId(db) !== request.systemSession.user.id) throw forbidden()

        const expectedType = upload ? backupPackageMediaType : body ? 'application/json' : null
        if (expectedType && request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== expectedType) {
          throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', upload ? '请选择工作台副本文件。' : '请求须使用 application/json。')
        }
        if (!expectedType && (Number(request.headers['content-length']) > 0 || request.headers['transfer-encoding'])) {
          throw new ApiError(422, 'INVALID_INPUT', '此接口无需请求体。')
        }
      },
      handler,
    })
  }

  return {
    register(app, getAccess) {
      app.decorateRequest('systemSession', null)
      app.addContentTypeParser(backupPackageMediaType, (_request, payload, done) => done(null, payload))

      route(app, getAccess, 'GET', '/settings', { owner: false }, async request => {
        const { user } = request.systemSession
        const settings = db.prepare(
          "SELECT can_create_workspaces AS canCreateWorkspaces FROM users WHERE id = ? AND status = 'active'",
        ).get(user.id)
        if (!settings) throw forbidden()
        const owner = bootstrapOwnerId(db) === user.id
        return {
          canCreateWorkspaces: settings.canCreateWorkspaces === 1,
          canMaintainSystem: owner,
          appVersion,
          schemaVersion: inspectMigrations(db).schemaVersion,
          supportedSchemaVersion: schemaMigrations.at(-1).version,
          ...(owner ? { directory: directory.directory, backupsDirectory: managedDirectory(directory) } : {}),
          snapshots: owner ? await listManagedSnapshots(db, directory) : [],
          maintenanceBusy: Boolean(activeOperation),
        }
      })

      route(app, getAccess, 'POST', '/backups', { body: nameBody }, async (request, reply) => {
        const name = backupName(request.body.name)
        const outcome = await replayable(request, '备份', name, async () => {
          const saved = await backupDatabase(directory.directory, { name })
          const verified = await verifyBackup(saved.directory)
          return { snapshot: snapshotSummary(verified) }
        })
        return reply.code(outcome.status).send(outcome.data)
      })

      route(app, getAccess, 'PATCH', '/backups/:snapshotId', { body: nameBody, params: backupParams }, async request => {
        const name = backupName(request.body.name)
        return withOperation('备份改名', async () => {
          const verified = await findManagedSnapshot(db, directory, request.params.snapshotId)
          return { snapshot: writeBackupName(verified, name) }
        })
      })

      route(app, getAccess, 'GET', '/backups/:snapshotId/download', { params: backupParams }, async (request, reply) => {
        const verified = await findManagedSnapshot(db, directory, request.params.snapshotId)
        const snapshot = snapshotSummary(verified)
        const manifest = { ...verified.manifest, name: snapshot.name }
        const { stream, length } = downloadBackupPackage({ ...verified, manifest })
        return reply.type(backupPackageMediaType)
          .header('Content-Length', length)
          .header('Content-Disposition', downloadDisposition(snapshot))
          .send(stream)
      })

      route(app, getAccess, 'POST', '/backups/import', { upload: true }, async (request, reply) => {
        return withOperation('副本导入', async () => {
          const { verified, alreadyPresent } = await importBackupPackage(request.body, {
            backupsDir: managedDirectory(directory),
            contentLength: Number(request.headers['content-length']),
            now,
          })
          return reply.code(alreadyPresent ? 200 : 201).send({ snapshot: snapshotSummary(verified), alreadyPresent })
        })
      })

      function recoveryRead(path, params, querystring, readData) {
        route(app, getAccess, 'GET', '/recovery-views/:recoveryId' + path, { params, querystring }, request => {
          const { workspaces } = readyAccess(getAccess)
          return recoveryViews.read(request, workspaces, data => readData(data, request.params, request.query))
        })
      }

      recoveryRead('', pathParams('recoveryId'), noQuery, ({ view, stamp, userId }) => ({
        name: view.name, createdAt: view.createdAt, restoredAt: stamp.restoredAt, directory: view.directory,
        user: { id: userId },
      }))
      recoveryRead('/workspaces', pathParams('recoveryId'), pageQuery, ({ listWorkspaces }, _params, query) => listWorkspaces(query))

      const recoveryWorkspace = '/workspaces/:workspaceId'
      const workspaceParams = pathParams('recoveryId', 'workspaceId')
      const messageParams = pathParams('recoveryId', 'workspaceId', 'messageId')
      const listFilters = { ...pageQuery.properties, q: text(0, 100), source: choice('web', 'wecom', 'wechat') }
      recoveryRead(recoveryWorkspace + '/messages', workspaceParams, object({
        ...listFilters, state: choice('queued', 'extracting', 'review_required', 'settled'),
      }), ({ messages, userId }, { workspaceId }, query) => messages.list(userId, workspaceId, query))
      recoveryRead(recoveryWorkspace + '/inbox-overview', workspaceParams, noQuery,
        ({ messages, userId }, { workspaceId }) => messages.overview(userId, workspaceId))
      recoveryRead(recoveryWorkspace + '/messages/:messageId', messageParams, noQuery,
        ({ messages, items, userId }, { workspaceId, messageId }) => {
          const detail = messages.get(userId, workspaceId, messageId)
          return detail.itemId && !detail.item ? { ...detail, item: items.get(userId, workspaceId, detail.itemId) } : detail
        })
      recoveryRead(recoveryWorkspace + '/messages/:messageId/history', messageParams, pageQuery,
        ({ messages, userId }, { workspaceId, messageId }, query) => messages.history(userId, workspaceId, messageId, query))
      recoveryRead(recoveryWorkspace + '/items', workspaceParams, object({
        ...listFilters, kind: choice('todo', 'notification', 'schedule'), state: choice('open', 'done', 'today', 'unread', 'read'),
        from: text(1, 40), to: text(1, 40),
      }, ['kind']), ({ items, userId }, { workspaceId }, query) => items.list(userId, workspaceId, query))

      route(app, getAccess, 'POST', '/restores', { body: object({ snapshotId: backupId }, ['snapshotId']) }, async (request, reply) => {
        const { snapshotId } = request.body
        const outcome = await replayable(request, '隔离恢复', snapshotId, async () => {
          const snapshot = await findManagedSnapshot(db, directory, snapshotId)
          const result = await restoreDatabase(directory.directory, {
            fromPath: snapshot.path,
            intoPath: recoveryTarget(directory),
            apply: true,
          })
          return {
            snapshotId,
            snapshotName: snapshotSummary(snapshot).name,
            recoveryId: randomUUID(),
            recoveryPath: result.directory,
            restore: publicRestoreResult(result),
          }
        })
        recoveryViews.remember(outcome.data, request.systemSession)
        return reply.code(outcome.status).send(outcome.data)
      })
    },
  }
}
