import { randomBytes } from 'node:crypto'
import { hashPassword } from '../access/password.mjs'
import { initializeInstance, instanceNeedsSetup } from '../storage/initialize.mjs'

const username = 'admin'
const resetHelp = `如需设置新的管理员口令，请先停止服务，再运行 npm run workbench -- user reset-password --username ${username}\n`

export function ensureInitialWorkspace(db, { input = process.stdin, output = process.stdout } = {}) {
  if (!instanceNeedsSetup(db)) {
    output.write(`已使用现有账号和工作区。${resetHelp}`)
    return
  }
  const workspaceName = '默认工作区'
  const password = randomBytes(24).toString('base64url')
  initializeInstance(db, { username, passwordHash: hashPassword(password), workspaceName })

  output.write(`已自动创建管理员 ${username} 和${workspaceName}。\n`)
  if (input.isTTY === true && output.isTTY === true) {
    output.write(`初始管理员口令 ${password}\n`)
  } else {
    output.write(resetHelp)
  }
}
