import { execFile, spawn } from 'node:child_process'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

async function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Headless Chrome did not exit')), timeoutMs)
    child.once('exit', () => {
      clearTimeout(timeout)
      resolve()
    })
  })
}

async function stopOwnedProcessTree(child) {
  if (child.exitCode === null && child.signalCode === null) {
    await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      timeout: 10_000,
    }).catch(error => {
      if (child.exitCode === null && child.signalCode === null) throw error
    })
    await waitForExit(child, 10_000)
  }
}

async function stopChromeProcessesForProfile(profileDirectory) {
  const profileBase64 = Buffer.from(profileDirectory, 'utf8').toString('base64')
  const script = `$profile = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${profileBase64}')); $owned = @(Get-CimInstance -ClassName Win32_Process | Where-Object { $_.Name -eq 'chrome.exe' -and $_.CommandLine -and $_.CommandLine.Contains($profile) }); foreach ($process in $owned) { & taskkill.exe /PID ([string]$process.ProcessId) /T /F 2>$null | Out-Null }`
  const encodedCommand = Buffer.from(script, 'utf16le').toString('base64')
  await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand], {
    windowsHide: true,
    timeout: 10_000,
  }).catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 150))
}

async function chromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      await access(candidate)
      return candidate
    } catch {
      // Try the next local Chrome installation path.
    }
  }
  throw new Error('Google Chrome was not found; set CHROME_PATH to chrome.exe')
}

class DevToolsConnection {
  #socket
  #nextId = 0
  #pending = new Map()
  #listeners = new Map()

  constructor(socket) {
    this.#socket = socket
    socket.addEventListener('message', event => {
      let message
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (message.id !== undefined) {
        const pending = this.#pending.get(message.id)
        if (!pending) return
        this.#pending.delete(message.id)
        clearTimeout(pending.timeout)
        if (message.error) pending.reject(new Error(`Chrome DevTools command failed: ${message.error.message}`))
        else pending.resolve(message.result || {})
        return
      }
      for (const listener of this.#listeners.get(message.method) || []) listener(message.params || {})
    })
    socket.addEventListener('close', () => {
      for (const pending of this.#pending.values()) {
        clearTimeout(pending.timeout)
        pending.reject(new Error('Chrome DevTools connection closed'))
      }
      this.#pending.clear()
    })
  }

  on(method, listener) {
    const listeners = this.#listeners.get(method) || new Set()
    listeners.add(listener)
    this.#listeners.set(method, listeners)
  }

  off(method, listener) {
    this.#listeners.get(method)?.delete(listener)
  }

  command(method, params = {}, timeoutMs = 10_000) {
    const id = ++this.#nextId
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`Chrome DevTools command timed out: ${method}`))
      }, timeoutMs)
      this.#pending.set(id, { resolve, reject, timeout })
      this.#socket.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate(expression, timeoutMs = 10_000) {
    const response = await this.command('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    }, timeoutMs)
    if (response.exceptionDetails) {
      throw new Error(`Chrome page evaluation failed: ${response.exceptionDetails.text || 'page exception'}`)
    }
    return response.result?.value
  }

  close() {
    this.#socket.close()
  }
}

function waitForSocket(socket, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Chrome DevTools websocket did not open')), timeoutMs)
    socket.addEventListener('open', () => {
      clearTimeout(timeout)
      resolve()
    }, { once: true })
    socket.addEventListener('error', () => {
      clearTimeout(timeout)
      reject(new Error('Chrome DevTools websocket failed'))
    }, { once: true })
  })
}

async function waitForDebugPort(profileDirectory, child, timeoutMs = 20_000) {
  const activePortPath = path.join(profileDirectory, 'DevToolsActivePort')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Headless Chrome exited before DevTools opened')
    try {
      const [portText] = (await readFile(activePortPath, 'utf8')).split(/\r?\n/u)
      const port = Number(portText)
      if (Number.isInteger(port) && port >= 1024 && port <= 65535) return port
    } catch (error) {
      // Chrome can briefly lock the file while writing the port on Windows.
      if (error.code !== 'ENOENT' && error.code !== 'EBUSY') throw error
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('Timed out waiting for Headless Chrome DevTools port')
}

export async function launchHeadlessChromePage(initialUrl) {
  if (process.platform !== 'win32') throw new Error('Headless Chrome process harness requires Windows')
  const executable = await chromeExecutable()
  const profileDirectory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-chrome-'))
  let child
  let connection
  let browserConnection

  try {
    child = spawn(executable, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0',
      '--remote-allow-origins=*',
      `--user-data-dir=${profileDirectory}`,
      'about:blank',
    ], { stdio: 'ignore', windowsHide: true })

    const port = await waitForDebugPort(profileDirectory, child)
    const baseUrl = `http://127.0.0.1:${port}`
    const versionResponse = await fetch(`${baseUrl}/json/version`)
    if (!versionResponse.ok) throw new Error('Headless Chrome DevTools endpoint is unavailable')
    const versionInfo = await versionResponse.json()
    const browserSocket = new WebSocket(versionInfo.webSocketDebuggerUrl)
    await waitForSocket(browserSocket)
    browserConnection = new DevToolsConnection(browserSocket)

    const createdTarget = await fetch(`${baseUrl}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' })
    if (!createdTarget.ok) throw new Error('Headless Chrome could not create a page target')
    const target = await createdTarget.json()
    const socket = new WebSocket(target.webSocketDebuggerUrl)
    await waitForSocket(socket)
    connection = new DevToolsConnection(socket)
    await connection.command('Page.enable')
    await connection.command('Runtime.enable')
    await connection.command('Network.enable')
    await connection.command('Page.setDeviceMetricsOverride', {
      width: 1365,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await connection.command('Page.navigate', { url: initialUrl })
    return {
      connection,
      child,
      profileDirectory,
      async close() {
        try {
          await browserConnection?.command('Browser.close', {}, 2_000)
        } catch {
          // The browser may already be exiting after a test failure.
        }
        connection?.close()
        browserConnection?.close()
        await stopOwnedProcessTree(child).catch(() => {})
        await stopChromeProcessesForProfile(profileDirectory)
        await rm(profileDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      },
    }
  } catch (error) {
    connection?.close()
    browserConnection?.close()
    if (child) await stopOwnedProcessTree(child).catch(() => {})
    await stopChromeProcessesForProfile(profileDirectory)
    await rm(profileDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    throw error
  }
}
