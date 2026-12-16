import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { SetupInputError, hashPassword, promptForPassword } from './local/setup.mjs'
import { StartupError, localDataDir, openDataDirectory } from './local/directory.mjs'
import {
  createLocalAccount, normalizeAccountUsername, resetLocalAccountPassword,
} from './local/accounts.mjs'
import { MaintenanceError, migrateDatabase } from './storage/migrate.mjs'
import { openSQLite } from './storage/sqlite.mjs'
import { instanceNeedsSetup } from './storage/initialize.mjs'

const usage = [
  '用法：',
  '  npm run workbench -- user add --username <name>',
  '  npm run workbench -- user reset-password --user <id>',
  '  npm run workbench -- user reset-password --username <name>',
].join('\n')

class CliError extends Error {
  constructor(message, exitCode = 2) {
    super(message)
    this.exitCode = exitCode
  }
}

function optionValue(args, option) {
  if (args.length !== 2 || args[0] !== option || !args[1] || args[1].startsWith('--')) {
    throw new CliError(usage)
  }
  return args[1]
}

function parseCommand(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) return { help: true }
  if (args[0] !== 'user') throw new CliError(usage)

  if (args[1] === 'add') {
    return { action: 'add', username: normalizeAccountUsername(optionValue(args.slice(2), '--username')) }
  }
  if (args[1] === 'reset-password') {
    const resetArgs = args.slice(2)
    if (resetArgs.length !== 2) throw new CliError(usage)
    if (resetArgs[0] === '--user') {
      const userId = resetArgs[1].trim()
      if (!userId) throw new CliError(usage)
      return { action: 'reset-password', userId }
    }
    if (resetArgs[0] === '--username') {
      return { action: 'reset-password', username: normalizeAccountUsername(resetArgs[1]) }
    }
    throw new CliError(usage)
  }

  throw new CliError(usage)
}

function installSignalHandlers(controller) {
  const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM']
  const abort = () => controller.abort()
  for (const signal of signals) process.on(signal, abort)
  return () => {
    for (const signal of signals) process.off(signal, abort)
  }
}

async function runAccountCommand(command, signal) {
  const dataDir = localDataDir()
  const databasePath = join(dataDir, 'workbench.sqlite')
  if (!existsSync(databasePath)) {
    throw new CliError('本机工作台尚未初始化。请先运行 npm start。', 3)
  }

  const directory = openDataDirectory(dataDir)
  let db
  try {
    if (!existsSync(directory.databasePath)) {
      throw new CliError('本机工作台数据库不存在。请先运行 npm start。', 3)
    }
    db = openSQLite(directory.databasePath)
    await migrateDatabase(db, directory)
    if (instanceNeedsSetup(db)) {
      throw new CliError('本机工作台尚未完成首次初始化。请先运行 npm start。', 3)
    }

    if (command.action === 'add') {
      if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(command.username)) {
        throw new SetupInputError('本机账号名称已存在。')
      }
      const password = await promptForPassword({
        signal,
        prompt: '新账号口令…',
        confirmationPrompt: '确认新账号口令…',
      })
      const { userId } = createLocalAccount(db, {
        username: command.username,
        passwordHash: hashPassword(password),
      })
      console.log(`已创建本机账号。用户 ID: ${userId}`)
      return
    }

    const user = command.userId
      ? db.prepare('SELECT id FROM users WHERE id = ?').get(command.userId)
      : db.prepare('SELECT id FROM users WHERE username = ?').get(command.username)
    if (!user) {
      throw new SetupInputError('本机账号不存在。')
    }
    const password = await promptForPassword({
      signal,
      prompt: '新口令…',
      confirmationPrompt: '确认新口令…',
    })
    resetLocalAccountPassword(db, { userId: user.id, passwordHash: hashPassword(password) })
    console.log('口令已重置，现有会话已注销。')
  } finally {
    try {
      db?.close()
    } finally {
      directory.close()
    }
  }
}

async function main(args = process.argv.slice(2)) {
  const controller = new AbortController()
  const removeSignalHandlers = installSignalHandlers(controller)

  try {
    const command = parseCommand(args)
    if (command.help) {
      console.log(usage)
      return
    }
    await runAccountCommand(command, controller.signal)
  } catch (error) {
    if (error.name === 'AbortError') {
      console.error('操作已取消。')
      process.exitCode = 130
    } else {
      console.error(error.message ?? '本机账号维护失败。')
      process.exitCode = error instanceof CliError || error instanceof SetupInputError
        ? error.exitCode ?? 2
        : error instanceof StartupError
          ? error.exitCode
          : error instanceof MaintenanceError
            ? 4
            : 3
    }
  } finally {
    removeSignalHandlers()
  }
}

main()
