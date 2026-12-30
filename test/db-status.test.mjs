import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { openDataDirectory, StartupError } from '../server/local/directory.mjs'
import { readDatabaseStatus } from '../server/storage/database-status.mjs'
import { copyDatabaseSnapshot, migrateDatabase, schemaMigrations } from '../server/storage/migrate.mjs'
import { openSQLite } from '../server/storage/sqlite.mjs'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const cliPath = fileURLToPath(new URL('../server/cli.mjs', import.meta.url))

async function createTempDirectory(t, prefix) {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function runStatusCommand(dataDir) {
  return spawnSync(process.execPath, [cliPath, 'db', 'status'], {
    cwd: projectRoot,
    env: { ...process.env, MESSAGE_WORKBENCH_DATA_DIR: dataDir },
    encoding: 'utf8',
  })
}

test('未初始化状态检查不创建数据目录或锁文件', async t => {
  const root = await createTempDirectory(t, 'message-workbench-status-empty-')
  const dataDir = path.join(root, 'not-created')

  const status = await readDatabaseStatus(dataDir)

  assert.equal(status.migrationStatus, 'uninitialized')
  assert.equal(status.schemaVersion, 0)
  assert.equal(status.lockStatus, 'available')
  assert.equal(status.latestBackup, null)
  assert.equal(existsSync(dataDir), false)
  assert.equal(existsSync(path.join(dataDir, '.writer-lock.sqlite')), false)
})

test('v8 状态显示待升级，升到当前版后返回升级前快照和 SHA-256', async t => {
  const dataDir = await createTempDirectory(t, 'message-workbench-status-upgrade-')
  const databasePath = path.join(dataDir, 'workbench.sqlite')
  const backupsDir = path.join(dataDir, 'backups')
  const database = openSQLite(databasePath)

  try {
    await migrateDatabase(database, {
      backupsDir,
      migrations: schemaMigrations.slice(0, 8),
    })

    const pending = await readDatabaseStatus(dataDir)
    assert.equal(pending.schemaVersion, 8)
    const currentVersion = schemaMigrations.at(-1).version
    assert.equal(pending.supportedSchemaVersion, currentVersion)
    assert.equal(pending.migrationStatus, 'pending')
    assert.deepEqual(pending.pendingVersions, schemaMigrations.slice(8).map(({ version }) => version))

    await migrateDatabase(database, { backupsDir })
    const current = await readDatabaseStatus(dataDir)
    assert.equal(current.schemaVersion, currentVersion)
    assert.equal(current.migrationStatus, 'current')
    assert.deepEqual(current.pendingVersions, [])
    assert.match(current.latestBackup.id, /^schema-v8-/u)
    assert.equal(current.latestBackup.schemaVersion, 8)
    assert.equal(current.latestBackup.integrity, 'ok')
    assert.match(current.latestBackup.createdAt, /^\d{4}-\d{2}-\d{2}T/u)

    const snapshotBytes = await readFile(current.latestBackup.path)
    assert.equal(current.latestBackup.sha256,
      createHash('sha256').update(snapshotBytes).digest('hex'))

    const importSnapshotDirectory = path.join(backupsDir, `m0-import-v${currentVersion}-test`)
    await mkdir(importSnapshotDirectory)
    await copyDatabaseSnapshot(database, path.join(importSnapshotDirectory, 'workbench.sqlite'))
    const withImportSnapshot = await readDatabaseStatus(dataDir)
    assert.equal(withImportSnapshot.latestBackup.id, `m0-import-v${currentVersion}-test`)
    assert.equal(withImportSnapshot.latestBackup.schemaVersion, currentVersion)
    assert.equal(withImportSnapshot.latestBackup.integrity, 'ok')
  } finally {
    database.close()
  }
})

test('运行实例锁状态为 held，状态读取不改数据库或锁文件', async t => {
  const dataDir = await createTempDirectory(t, 'message-workbench-status-lock-')
  const directory = openDataDirectory(dataDir)
  let database

  try {
    database = openSQLite(directory.databasePath)
    await migrateDatabase(database, directory)

    const databaseBefore = await readFile(directory.databasePath)
    const lockPath = path.join(dataDir, '.writer-lock.sqlite')
    const lockBefore = await readFile(lockPath)
    const status = await readDatabaseStatus(dataDir)
    const databaseAfter = await readFile(directory.databasePath)
    const lockAfter = await readFile(lockPath)

    assert.equal(status.lockStatus, 'held')
    assert.deepEqual(databaseAfter, databaseBefore)
    assert.deepEqual(lockAfter, lockBefore)
  } finally {
    database?.close()
    directory.close()
  }
})

test('未知结构和不匹配迁移账本状态以退出码 4 报告', async t => {
  const root = await createTempDirectory(t, 'message-workbench-status-incompatible-')
  const cases = [
    {
      name: 'unknown-structure',
      sql: 'CREATE TABLE unrelated_content (value TEXT NOT NULL) STRICT;',
    },
    {
      name: 'bad-ledger',
      sql: `
        CREATE TABLE schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          checksum TEXT NOT NULL
        ) STRICT;
        INSERT INTO schema_migrations VALUES (1, 'unrecognized', '${'0'.repeat(64)}');
      `,
    },
  ]

  for (const entry of cases) {
    const dataDir = path.join(root, entry.name)
    await mkdir(dataDir)
    const database = openSQLite(path.join(dataDir, 'workbench.sqlite'))
    try {
      database.exec(entry.sql)
    } finally {
      database.close()
    }

    const status = await readDatabaseStatus(dataDir)
    assert.equal(status.migrationStatus, 'incompatible', entry.name)
    const command = runStatusCommand(dataDir)
    assert.equal(command.status, 4, command.stderr)
    assert.equal(JSON.parse(command.stdout).migrationStatus, 'incompatible')
  }
})

test('锁路径、数据库路径和备份目录的文件类型异常以 StartupError 3 报告', async t => {
  const root = await createTempDirectory(t, 'message-workbench-status-paths-')
  const invalidLockDir = path.join(root, 'invalid-lock')
  await mkdir(invalidLockDir)
  await mkdir(path.join(invalidLockDir, '.writer-lock.sqlite'))
  await assert.rejects(
    readDatabaseStatus(invalidLockDir),
    error => error instanceof StartupError && error.exitCode === 3,
  )

  const invalidDatabaseDir = path.join(root, 'invalid-database')
  await mkdir(invalidDatabaseDir)
  await mkdir(path.join(invalidDatabaseDir, 'workbench.sqlite'))
  await assert.rejects(
    readDatabaseStatus(invalidDatabaseDir),
    error => error instanceof StartupError && error.exitCode === 3,
  )

  const invalidBackupsDir = path.join(root, 'invalid-backups')
  await mkdir(invalidBackupsDir)
  await writeFile(path.join(invalidBackupsDir, 'backups'), 'file')
  await assert.rejects(
    readDatabaseStatus(invalidBackupsDir),
    error => error instanceof StartupError && error.exitCode === 3,
  )
})
