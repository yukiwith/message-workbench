import { execFile, fork } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync } from 'node:fs'
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { publishDeploymentEvent, subscribeDeploymentEvents } from './local-deploy-events.mjs'
import { githubDeploymentSource } from './local-deploy-github.mjs'

const exec = promisify(execFile)
const configPath = process.argv[2]
const config = JSON.parse(await readFile(configPath, 'utf8'))
const branches = config.branches ?? [config.branch]
if (!Array.isArray(branches) || branches.length === 0 || branches.some(branch => typeof branch !== 'string' || !branch)) {
  throw new Error('Configure at least one deployment branch.')
}
const installDir = await realpath(dirname(configPath))
const events = JSON.parse(await readFile(join(installDir, 'events.json'), 'utf8'))
const releaseRoot = join(installDir, 'releases')
await mkdir(releaseRoot, { recursive: true })
const releases = await realpath(releaseRoot)
if (releases.toLowerCase() !== releaseRoot.toLowerCase()) throw new Error('The releases directory must be inside the deployment directory')
const activePath = join(installDir, 'active.json')
const rejectedPath = join(installDir, 'rejected.json')
const logPath = join(installDir, 'deploy.log')
const shaPattern = /^[0-9a-f]{40}$/u
const loopback = '127.0.0.1'
const shutdown = new AbortController()
if (process.env.WORKBENCH_DEPLOY_TASK_PIPE === '1') {
  process.stdin.once('end', () => shutdown.abort())
  process.stdin.resume()
}

function log(message) {
  appendFileSync(logPath, `${new Date().toISOString()} ${message}\n`)
}

async function readState(path) {
  try {
    const record = JSON.parse(await readFile(path, 'utf8'))
    if (!shaPattern.test(record.sha)) throw new Error('Invalid deployment state SHA')
    return record
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function saveState(path, value) {
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(value)}\n`)
  await rename(temporary, path)
}

async function availablePort(port = 0) {
  const server = createServer().listen(port, loopback)
  await once(server, 'listening')
  const available = server.address().port
  await promisify(server.close.bind(server))()
  return available
}

async function healthy(port) {
  try {
    const response = await fetch(`http://${loopback}:${port}/api/v1/health`, {
      signal: AbortSignal.timeout(1500),
    })
    return response.ok && (await response.json()).state === 'ready'
  } catch {
    return false
  }
}

function exited(child) {
  return !child?.pid || child.exitCode !== null || child.signalCode !== null
}

async function stopApplication(child) {
  if (exited(child)) return
  const stopped = once(child, 'exit', { signal: AbortSignal.timeout(15_000) })
  if (child.connected) child.send('stop', () => {})
  try {
    await stopped
  } catch (error) {
    if (error.name !== 'AbortError') throw error
    if (exited(child)) return
    const terminated = once(child, 'exit', { signal: AbortSignal.timeout(5_000) })
    child.kill()
    await terminated
  }
}

async function startApplication(directory, dataDir, port) {
  const child = fork(join(directory, 'server', 'start.mjs'), [], {
    cwd: directory,
    env: {
      ...process.env,
      MESSAGE_WORKBENCH_DATA_DIR: dataDir,
      MESSAGE_WORKBENCH_PORT: String(port),
    },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
  })
  let ready = false
  let processError
  child.on('message', message => { ready ||= message === 'ready' })
  child.on('error', error => { processError = error })
  try {
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      if (processError) throw processError
      if (exited(child)) throw new Error(`Workbench exited before readiness (${child.exitCode ?? child.signalCode})`)
      if (ready && await healthy(port)) return child
      await delay(200)
    }
    throw new Error('Workbench readiness check timed out')
  } catch (error) {
    await stopApplication(child)
    throw error
  }
}

async function prepareRelease(source, run) {
  const directory = join(releases, run.sha)
  try {
    if ((await realpath(directory)).toLowerCase() !== directory.toLowerCase()) throw new Error('Invalid release directory')
    await access(join(directory, 'server', 'start.mjs'))
    return directory
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  const stage = await mkdtemp(join(releases, '.stage-'))
  const packagePath = join(stage, 'deployment.zip')
  const stagedApp = join(stage, 'app')
  try {
    await mkdir(stagedApp)
    await source.download(run, packagePath)
    await exec('tar.exe', ['-xf', packagePath, '-C', stagedApp], { windowsHide: true, timeout: 30_000 })
    await access(join(stagedApp, 'dist', 'index.html'))
    const npm = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    await exec(process.execPath, [npm, 'ci', '--prefer-offline', '--no-audit', '--no-fund'], {
      cwd: stagedApp,
      windowsHide: true,
      timeout: 180_000,
    })
    const smoke = await startApplication(stagedApp, join(stage, 'smoke-data'), await availablePort())
    await stopApplication(smoke)
    await rename(stagedApp, directory)
    log(`Staged ${run.sha} from Actions run ${run.id}/${run.attempt}; isolated startup passed`)
    return directory
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 })
  }
}

let active = await readState(activePath)
let rejected = await readState(rejectedPath)
let application
let queued = Promise.resolve()

function enqueue(operation) {
  const next = queued.then(operation)
  queued = next.catch(() => {})
  return next
}

function supervise(child, recover = true) {
  application = child
  child.once('exit', (code, signal) => {
    if (application !== child) return
    application = undefined
    log(`Workbench PID ${child.pid} exited (${code ?? signal})`)
    if (recover && !shutdown.signal.aborted) {
      enqueue(() => restoreActive(false)).catch(error => log(`Restart failed: ${error.message}`))
    }
  })
}

async function stopCurrent() {
  const previous = application
  application = undefined
  try {
    await stopApplication(previous)
  } catch (error) {
    if (!exited(previous)) application = previous
    throw error
  }
}

async function restoreActive(recover = true) {
  if (!active || !exited(application)) return
  await availablePort(config.port)
  supervise(await startApplication(join(releases, active.sha), config.dataDir, config.port), recover)
  log(`Serving ${active.sha} on port ${config.port} (PID ${application.pid})`)
}

async function recordDeployment(run, branch) {
  const deployed = {
    sha: run.sha,
    branch,
    runId: run.id,
    runNumber: run.runNumber,
    deployedAt: active?.sha === run.sha ? active.deployedAt : new Date().toISOString(),
  }
  await saveState(activePath, deployed)
  active = deployed
}

async function deploy(source, request, run) {
  const directory = await prepareRelease(source, run)
  if (shutdown.signal.aborted || Date.now() >= request.expiresAt) return 'superseded'
  if (!await source.testedRun(request) || await source.head() !== run.sha) {
    return 'superseded'
  }
  if (exited(application)) await availablePort(config.port)

  const previous = active
  await stopCurrent()
  try {
    supervise(await startApplication(directory, config.dataDir, config.port))
    await recordDeployment(run, request.branch)
  } catch (error) {
    log(`Deployment ${run.sha} failed: ${error.message}`)
    rejected = { sha: run.sha, id: run.id, attempt: request.attempt }
    try {
      await stopCurrent()
      await restoreActive()
    } finally {
      await saveState(rejectedPath, rejected)
    }
    return 'failed'
  }

  log(`Deployed ${run.sha} from Actions run ${run.id}/${run.attempt} on port ${config.port} (PID ${application.pid})`)
  try {
    for (const entry of await readdir(releases, { withFileTypes: true })) {
      if (entry.isDirectory() && shaPattern.test(entry.name) && entry.name !== active.sha && entry.name !== previous?.sha) {
        const obsolete = join(releases, entry.name)
        if ((await realpath(obsolete)).toLowerCase() === obsolete.toLowerCase()) {
          await rm(obsolete, { recursive: true, force: true, maxRetries: 3 })
        }
      }
    }
  } catch (error) {
    log(`Release cleanup failed: ${error.message}`)
  }
  return 'deployed'
}

function accepts(request) {
  const now = Date.now()
  return request?.type === 'deploy'
    && request.repository === config.repository && branches.includes(request.branch)
    && typeof request.sha === 'string' && shaPattern.test(request.sha)
    && typeof request.requestId === 'string' && /^[0-9a-f-]{36}$/u.test(request.requestId)
    && [request.runId, request.attempt, request.buildAttempt].every(value => Number.isSafeInteger(value) && value > 0)
    && Number.isSafeInteger(request.expiresAt) && request.expiresAt > now && request.expiresAt <= now + 16 * 60_000
}

async function handleRequest(request) {
  log(`Received CI deployment event for ${request.branch} at ${request.sha} from Actions run ${request.runId}/${request.attempt}`)
  const source = await githubDeploymentSource({ repository: config.repository, branch: request.branch })
  const run = await source.testedRun(request)
  if (!run || await source.head() !== request.sha) return 'superseded'
  const deployedRunNumber = active ? active.runNumber ?? await source.deployedRunNumber(active) : 0
  if (run.runNumber < deployedRunNumber) {
    log(`Skipped Actions run ${run.id} because workflow run ${deployedRunNumber} is already deployed`)
    return 'superseded'
  }
  if (active?.sha === request.sha && !exited(application) && await healthy(config.port)) {
    await recordDeployment(run, request.branch)
    return 'deployed'
  }
  if (rejected?.id === request.runId && rejected.attempt === request.attempt) return 'failed'
  return deploy(source, request, run)
}

async function reply(request, status) {
  const { requestId, sha, runId, attempt } = request
  try {
    await publishDeploymentEvent(events, 'result', { type: 'result', requestId, sha, runId, attempt, status })
  } catch {
    log(`Could not deliver the deployment result for Actions run ${runId}/${attempt}`)
  }
}

await enqueue(() => restoreActive()).catch(error => log(`Active version startup failed: ${error.message}`))
log(`Subscribing to CI deployment events for ${config.repository} branches ${branches.join(', ')} on port ${config.port}`)
try {
  for await (const request of subscribeDeploymentEvents(events, 'request', {
    signal: shutdown.signal,
    onConnected: () => log('CI deployment event stream connected'),
  })) {
    if (!accepts(request)) continue
    const status = await enqueue(() => handleRequest(request)).catch(error => {
      log(`Deployment ${request.sha} failed: ${error.message}`)
      return 'failed'
    })
    await reply(request, status)
  }
} finally {
  await enqueue(stopCurrent)
}
