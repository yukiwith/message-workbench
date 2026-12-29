import { execFile, fork } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync } from 'node:fs'
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { githubDeploymentSource } from './local-deploy-github.mjs'

const exec = promisify(execFile)
const configPath = process.argv[2]
const stageOnly = process.argv[3] === '--stage-only'
const config = JSON.parse(await readFile(configPath, 'utf8'))
const installDir = await realpath(dirname(configPath))
const releaseRoot = join(installDir, 'releases')
await mkdir(releaseRoot, { recursive: true })
const releases = await realpath(releaseRoot)
if (releases.toLowerCase() !== releaseRoot.toLowerCase()) throw new Error('The releases directory must be inside the deployment directory')
const activePath = join(installDir, 'active.json')
const rejectedPath = join(installDir, 'rejected.json')
const logPath = join(installDir, 'deploy.log')
const shaPattern = /^[0-9a-f]{40}$/u
const loopback = '127.0.0.1'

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

async function restoreActive() {
  if (!active || !exited(application)) return
  await availablePort(config.port)
  application = await startApplication(join(releases, active.sha), config.dataDir, config.port)
  log(`Serving ${active.sha} on port ${config.port} (PID ${application.pid})`)
}

async function deploy(source, run) {
  const directory = await prepareRelease(source, run)
  const currentRun = await source.testedRun(run.sha)
  if (currentRun?.id !== run.id || currentRun.attempt !== run.attempt) return
  if (await source.head() !== run.sha) return
  if (exited(application)) await availablePort(config.port)

  const previous = active
  await stopApplication(application)
  try {
    application = await startApplication(directory, config.dataDir, config.port)
    const deployed = { sha: run.sha, runId: run.id, deployedAt: new Date().toISOString() }
    await saveState(activePath, deployed)
    active = deployed
  } catch (error) {
    log(`Deployment ${run.sha} failed: ${error.message}`)
    rejected = run
    try {
      await stopApplication(application)
      await restoreActive()
    } finally {
      await saveState(rejectedPath, rejected)
    }
    return
  }

  log(`Deployed ${run.sha} from Actions run ${run.id}/${run.attempt} on port ${config.port} (PID ${application.pid})`)
  for (const entry of await readdir(releases, { withFileTypes: true })) {
    if (entry.isDirectory() && shaPattern.test(entry.name) && entry.name !== active.sha && entry.name !== previous?.sha) {
      const obsolete = join(releases, entry.name)
      if ((await realpath(obsolete)).toLowerCase() === obsolete.toLowerCase()) {
        await rm(obsolete, { recursive: true, force: true, maxRetries: 3 })
      }
    }
  }
}

if (stageOnly) {
  const source = await githubDeploymentSource(config)
  const sha = await source.head()
  const run = await source.testedRun(sha)
  if (!run) throw new Error(`Branch ${config.branch} has no successful push run for ${sha}`)
  await prepareRelease(source, run)
  console.log(sha)
} else {
  log(`Watching ${config.repository} branch ${config.branch} on port ${config.port}`)
  let lastError
  while (true) {
    try {
      await restoreActive().catch(error => {
        const message = `Active version startup failed: ${error.message}`
        if (message !== lastError) log(message)
        lastError = message
      })
      const source = await githubDeploymentSource(config)
      const sha = await source.head()
      if (sha !== active?.sha) {
        const run = await source.testedRun(sha)
        if (run && (run.id !== rejected?.id || run.attempt !== rejected.attempt)) await deploy(source, run)
      }
      lastError = undefined
    } catch (error) {
      if (error.message !== lastError) log(error.message)
      lastError = error.message
    }
    await delay(60_000)
  }
}
