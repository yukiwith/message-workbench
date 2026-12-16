import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

function parseLocalEndpoint(value) {
  const separator = value.lastIndexOf(':')
  if (separator <= 0) return null
  const portText = value.slice(separator + 1)
  if (!/^\d+$/u.test(portText)) return null
  return { address: value.slice(0, separator), port: Number(portText) }
}

export async function assertWindowsLoopbackListener(port) {
  if (process.platform !== 'win32') return
  assert(Number.isInteger(port) && port >= 1 && port <= 65_535, '监听端口必须是有效 TCP 端口')

  const { stdout } = await execFileAsync('netstat.exe', ['-ano'], {
    windowsHide: true,
    timeout: 8_000,
  })
  const localAddresses = new Set()
  for (const line of stdout.split(/\r?\n/u)) {
    const [protocol, localEndpoint, _remoteEndpoint, state] = line.trim().split(/\s+/u)
    if (protocol?.toUpperCase() !== 'TCP' || state?.toUpperCase() !== 'LISTENING') continue
    const endpoint = parseLocalEndpoint(localEndpoint ?? '')
    if (endpoint?.port === port) localAddresses.add(endpoint.address)
  }

  assert.deepEqual([...localAddresses].sort(), ['127.0.0.1'])
}
