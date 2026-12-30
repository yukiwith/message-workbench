import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { inWriteTransaction } from './sqlite.mjs'

export const schemaMigrations = Object.freeze([
  Object.freeze({
    version: 1,
    name: 'initial',
    sql: readFileSync(new URL('./migrations/001-initial.sql', import.meta.url), 'utf8'),
  }),
  Object.freeze({
    version: 2,
    name: 'local-access',
    sql: readFileSync(new URL('./migrations/002-local-access.sql', import.meta.url), 'utf8'),
  }),
  Object.freeze({
    version: 3,
    name: 'web-inbox',
    sql: readFileSync(new URL('./migrations/003-web-inbox.sql', import.meta.url), 'utf8'),
  }),
  Object.freeze({
    version: 4,
    name: 'item-workflows',
    sql: readFileSync(new URL('./migrations/004-item-workflows.sql', import.meta.url), 'utf8'),
  }),
  Object.freeze({
    version: 5,
    name: 'channel-bridge',
    sql: readFileSync(new URL('./migrations/005-channel-bridge.sql', import.meta.url), 'utf8'),
  }),
  Object.freeze({
    version: 6,
    name: 'wecom-binding-enrollment',
    sql: readFileSync(new URL('./migrations/006-wecom-binding-enrollment.sql', import.meta.url), 'utf8'),
  }),
  Object.freeze({
    version: 7,
    name: 'wecom-reenrollment',
    sql: readFileSync(new URL('./migrations/007-wecom-reenrollment.sql', import.meta.url), 'utf8'),
  }),
  Object.freeze({
    version: 8,
    name: 'local-wecom-configuration',
    sql: readFileSync(new URL('./migrations/008-local-wecom-configuration.sql', import.meta.url), 'utf8'),
  }),
  Object.freeze({
    version: 9,
    name: 'm0-import-sources',
    sql: readFileSync(new URL('./migrations/009-m0-import-sources.sql', import.meta.url), 'utf8'),
  }),
  Object.freeze({
    version: 10,
    name: 'workspace-data-management',
    sql: readFileSync(new URL('./migrations/010-workspace-data-management.sql', import.meta.url), 'utf8'),
  }),
  Object.freeze({
    version: 11,
    name: 'restore-isolation',
    sql: readFileSync(new URL('./migrations/011-restore-isolation.sql', import.meta.url), 'utf8'),
  }),
  Object.freeze({
    version: 12,
    name: 'user-preferences',
    sql: readFileSync(new URL('./migrations/012-user-preferences.sql', import.meta.url), 'utf8'),
  }),
  Object.freeze({
    version: 13,
    name: 'managed-backup-names',
    sql: readFileSync(new URL('./migrations/013-managed-backup-names.sql', import.meta.url), 'utf8'),
  }),
])

export class MaintenanceError extends Error {}

export function assertIntegrity(db) {
  if (db.prepare('PRAGMA integrity_check(1)').get().integrity_check !== 'ok'
      || db.prepare('PRAGMA foreign_key_check').get()) {
    throw new MaintenanceError('SQLite 完整性或外键校验失败。')
  }
}

export async function sha256File(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

function appliedMigrations(db) {
  const tables = db.prepare("SELECT name, type FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all()
  if (tables.some(({ name, type }) => name === 'schema_migrations' && type === 'table')) {
    const rows = db.prepare('SELECT version, name, checksum FROM schema_migrations ORDER BY version').all()
    if (rows.length > 0) return rows
  } else if (tables.length === 0 && db.prepare('PRAGMA user_version').get().user_version === 0) {
    return []
  }
  throw new MaintenanceError('无法识别数据库版本。请保留原库并使用独立的数据目录启动。')
}

function migrationPlan(migrations) {
  return migrations.map(({ version, name, sql, verify }, index) => {
    if (version !== index + 1) throw new MaintenanceError('数据库迁移版本必须从 1 开始连续编号。')
    const canonicalSql = sql.replaceAll('\r\n', '\n')
    const checksum = createHash('sha256').update(canonicalSql).digest('hex')
    return { version, name, sql: canonicalSql, verify, checksum }
  })
}

function inspectMigrationPlan(db, plan) {
  const applied = appliedMigrations(db)
  for (const [index, record] of applied.entries()) {
    const step = plan[index]
    if (!step || step.version !== record.version || step.name !== record.name || step.checksum !== record.checksum) {
      throw new MaintenanceError(`数据库迁移版本或校验值不匹配（v${record.version}）。`)
    }
  }

  const schemaVersion = applied.at(-1)?.version ?? 0
  const pendingVersions = plan.slice(applied.length).map(({ version }) => version)
  const migrationStatus = applied.length === 0
    ? 'uninitialized'
    : pendingVersions.length > 0
      ? 'pending'
      : 'current'
  return {
    schemaVersion,
    supportedSchemaVersion: plan.length,
    migrationStatus,
    pendingVersions,
  }
}

export function inspectMigrations(db, migrations = schemaMigrations) {
  return inspectMigrationPlan(db, migrationPlan(migrations))
}

export async function copyDatabaseSnapshot(db, destination) {
  const parent = dirname(destination)
  if (!existsSync(parent) || !statSync(parent).isDirectory()) {
    throw new MaintenanceError('数据库快照目标目录不存在。')
  }
  if (existsSync(destination)) throw new MaintenanceError('数据库快照目标文件已存在。')

  const pending = `${destination}.partial`
  if (existsSync(pending)) throw new MaintenanceError('数据库快照临时文件已存在。')
  await backup(db, pending)
  const snapshot = new DatabaseSync(pending, { readOnly: true })
  try {
    assertIntegrity(snapshot)
  } finally {
    snapshot.close()
  }
  renameSync(pending, destination)
  return destination
}

async function snapshotBeforeUpgrade(db, backupsDir, version) {
  mkdirSync(backupsDir, { recursive: true })
  const directory = mkdtempSync(join(backupsDir, `schema-v${version}-`))
  return copyDatabaseSnapshot(db, join(directory, 'workbench.sqlite'))
}

// Call while holding the instance's writer lock and before opening business routes.
export async function migrateDatabase(db, { backupsDir, migrations = schemaMigrations }) {
  let snapshotPath
  let pendingVersion
  try {
    const plan = migrationPlan(migrations)
    const status = inspectMigrationPlan(db, plan)
    const pending = plan.slice(status.schemaVersion)
    if (status.schemaVersion > 0 && pending.length > 0) {
      snapshotPath = await snapshotBeforeUpgrade(db, backupsDir, status.schemaVersion)
    }

    if (db.prepare('PRAGMA journal_mode = WAL').get().journal_mode !== 'wal') {
      throw new MaintenanceError('无法为本地数据库启用 WAL。')
    }
    for (const step of pending) {
      pendingVersion = step.version
      inWriteTransaction(db, () => {
        if (step.version === 1) {
          db.exec(`
            CREATE TABLE schema_migrations (
              version INTEGER PRIMARY KEY CHECK (version > 0),
              name TEXT NOT NULL,
              checksum TEXT NOT NULL CHECK (length(checksum) = 64),
              applied_at INTEGER NOT NULL
            ) STRICT;
          `)
        }
        db.exec(step.sql)
        step.verify?.(db)
        assertIntegrity(db)
        db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?, ?)')
          .run(step.version, step.name, step.checksum, Date.now())
      })
    }
    return plan.length
  } catch (error) {
    if (error instanceof MaintenanceError && pendingVersion === undefined) throw error
    const stage = pendingVersion === undefined ? '无法检查数据库版本或创建升级快照。' : `数据库迁移 v${pendingVersion} 失败。`
    const detail = snapshotPath ? ` 升级前快照位于 ${snapshotPath}` : ''
    throw new MaintenanceError(`${stage}${detail}`, { cause: error })
  }
}
