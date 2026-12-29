import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { access, mkdir, rename, rm } from 'node:fs/promises'
import { Agent, request as httpsRequest } from 'node:https'
import { basename, dirname, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const apiBase = 'https://api.github.com'
const workflowFile = 'ci-cd.yml'
const credentialTimeoutMs = 10_000
const requestTimeoutMs = 20_000
const maxArtifactSize = 512 * 1024 * 1024
const shaPattern = /^(?:[a-f\d]{40}|[a-f\d]{64})$/iu
const secureAgent = new Agent({ keepAlive: true, rejectUnauthorized: true })

function parseRepository(repository) {
  if (typeof repository !== 'string') throw new Error('GitHub repository is invalid.')

  const segments = repository.split('/')
  if (segments.length !== 2 || segments.some(segment => !/^[a-z\d][a-z\d-]*$/iu.test(segment))) {
    throw new Error('GitHub repository is invalid.')
  }

  return segments.map(encodeURIComponent).join('/')
}

function encodeBranch(branch) {
  if (typeof branch !== 'string' || branch.length === 0 || branch.length > 255) {
    throw new Error('GitHub deployment branch is invalid.')
  }

  const segments = branch.split('/')
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || segment.startsWith('.'))) {
    throw new Error('GitHub deployment branch is invalid.')
  }

  return segments.map(encodeURIComponent).join('/')
}

function validSha(sha) {
  return typeof sha === 'string' && shaPattern.test(sha)
}

function credentialFill(repository) {
  return new Promise((resolveCredential, rejectCredential) => {
    let child

    try {
      child = spawn('git', ['credential', 'fill'], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'Never',
        },
      })
    } catch {
      rejectCredential(new Error('GitHub authentication is unavailable.'))
      return
    }

    const outputChunks = []
    let outputBytes = 0
    let settled = false
    const timer = setTimeout(() => {
      child.kill()
      settle(new Error('GitHub authentication timed out.'))
    }, credentialTimeoutMs)
    timer.unref()

    function settle(error, token) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) rejectCredential(error)
      else resolveCredential(token)
    }

    child.stdout.on('data', chunk => {
      outputBytes += chunk.length
      if (outputBytes > 16 * 1024) {
        child.kill()
        settle(new Error('GitHub authentication response is invalid.'))
        return
      }
      outputChunks.push(chunk)
    })

    child.once('error', () => settle(new Error('GitHub authentication is unavailable.')))
    child.once('close', code => {
      if (settled) return
      if (code !== 0) {
        settle(new Error('GitHub authentication is unavailable.'))
        return
      }

      const credentialOutput = Buffer.concat(outputChunks).toString('utf8')
      const token = credentialOutput.match(/^password=(.+)$/mu)?.[1]
      if (!token || /[\r\n]/u.test(token)) {
        settle(new Error('GitHub authentication is unavailable.'))
        return
      }

      settle(undefined, token)
    })

    child.stdin.once('error', () => {
      child.kill()
      settle(new Error('GitHub authentication is unavailable.'))
    })
    child.stdin.end(`protocol=https\nhost=github.com\npath=${repository}.git\n\n`)
  })
}

function makeHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'message-workbench-local-deploy',
  }
}

function requestHttps(url, headers = {}, timeoutMs = requestTimeoutMs) {
  if (!(url instanceof URL) || url.protocol !== 'https:') {
    return Promise.reject(new Error('GitHub HTTPS request is invalid.'))
  }

  return new Promise((resolveResponse, rejectResponse) => {
    let settled = false
    const request = httpsRequest(url, {
      agent: secureAgent,
      headers,
      method: 'GET',
      timeout: timeoutMs,
    }, response => {
      settled = true
      resolveResponse(response)
    })

    request.once('timeout', () => request.destroy(new Error('HTTPS request timed out.')))
    request.once('error', () => {
      if (settled) return
      settled = true
      rejectResponse(new Error('HTTPS request failed.'))
    })
    request.end()
  })
}

async function apiJson(url, token) {
  if (url.origin !== apiBase) throw new Error('GitHub API request is invalid.')

  let response
  try {
    response = await requestHttps(url, makeHeaders(token))
  } catch {
    throw new Error('GitHub API request failed.')
  }

  if (response.statusCode !== 200) {
    response.resume()
    throw new Error(`GitHub API request failed (HTTP ${response.statusCode}).`)
  }

  try {
    const chunks = []
    let bytes = 0
    for await (const chunk of response) {
      bytes += chunk.length
      if (bytes > 8 * 1024 * 1024) {
        response.destroy()
        throw new Error('GitHub API response is too large.')
      }
      chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('GitHub API response is invalid.')
  }
}

function compareRuns(left, right) {
  return left.run_number - right.run_number
    || (left.run_attempt ?? 0) - (right.run_attempt ?? 0)
    || left.id - right.id
}

async function fetchArtifactRedirect(url, token) {
  if (url.origin !== apiBase) throw new Error('GitHub artifact request is invalid.')

  let response
  try {
    response = await requestHttps(url, makeHeaders(token))
  } catch {
    throw new Error('GitHub artifact download failed.')
  }

  if (response.statusCode !== 302) {
    response.resume()
    throw new Error('GitHub artifact download failed.')
  }

  const location = response.headers.location
  response.resume()
  if (!location) throw new Error('GitHub artifact download failed.')

  let redirectUrl
  try {
    redirectUrl = new URL(location, url)
  } catch {
    throw new Error('GitHub artifact download failed.')
  }

  if (redirectUrl.protocol !== 'https:') throw new Error('GitHub artifact download failed.')
  return redirectUrl
}

async function downloadStream(url, tempPath, expectedBytes, expectedDigest) {
  let response
  try {
    response = await requestHttps(url)
  } catch {
    throw new Error('GitHub artifact download failed.')
  }

  for (let redirects = 0; response.statusCode >= 300 && response.statusCode < 400; redirects += 1) {
    if (redirects >= 4) {
      response.resume()
      throw new Error('GitHub artifact download failed.')
    }

    const location = response.headers.location
    response.resume()
    if (!location) throw new Error('GitHub artifact download failed.')

    let redirectUrl
    try {
      redirectUrl = new URL(location, url)
    } catch {
      throw new Error('GitHub artifact download failed.')
    }

    if (redirectUrl.protocol !== 'https:') throw new Error('GitHub artifact download failed.')
    url = redirectUrl

    try {
      response = await requestHttps(url)
    } catch {
      throw new Error('GitHub artifact download failed.')
    }
  }

  if (response.statusCode !== 200) {
    response.resume()
    throw new Error('GitHub artifact download failed.')
  }

  const hash = createHash('sha256')
  let bytes = 0
  const hashWhileStreaming = new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length
      if (bytes > expectedBytes || bytes > maxArtifactSize) {
        callback(new Error('GitHub artifact size does not match.'))
        return
      }

      hash.update(chunk)
      callback(null, chunk)
    },
  })

  try {
    await pipeline(
      response,
      hashWhileStreaming,
      createWriteStream(tempPath, { flags: 'wx', mode: 0o600 }),
      { signal: AbortSignal.timeout(requestTimeoutMs * 30) },
    )
  } catch {
    throw new Error('GitHub artifact download failed.')
  }

  if (bytes !== expectedBytes || `sha256:${hash.digest('hex')}` !== expectedDigest.toLowerCase()) {
    throw new Error('GitHub artifact integrity check failed.')
  }
}

export async function githubDeploymentSource({ repository, branch }) {
  const repositoryPath = parseRepository(repository)
  const branchPath = encodeBranch(branch)
  const token = await credentialFill(repository)
  const workflowRunsUrl = new URL(
    `/repos/${repositoryPath}/actions/workflows/${workflowFile}/runs`,
    apiBase,
  )
  const artifactRunsUrl = new URL(`/repos/${repositoryPath}/actions/runs`, apiBase)

  async function head() {
    const branchDetails = await apiJson(
      new URL(`/repos/${repositoryPath}/branches/${branchPath}`, apiBase),
      token,
    )
    const sha = branchDetails.commit?.sha
    if (!validSha(sha)) throw new Error('GitHub deployment branch response is invalid.')
    return sha.toLowerCase()
  }

  async function testedRun(sha) {
    if (!validSha(sha)) throw new Error('GitHub deployment commit is invalid.')
    const commitSha = sha.toLowerCase()
    const runs = []
    const perPage = 100
    const maxPages = 10
    let totalCount = 0

    for (let page = 1; page <= maxPages; page += 1) {
      const url = new URL(workflowRunsUrl)
      url.searchParams.set('branch', branch)
      url.searchParams.set('event', 'push')
      url.searchParams.set('head_sha', commitSha)
      url.searchParams.set('per_page', String(perPage))
      url.searchParams.set('page', String(page))

      const result = await apiJson(url, token)
      if (!Array.isArray(result.workflow_runs)) {
        throw new Error('GitHub workflow response is invalid.')
      }

      totalCount = result.total_count
      runs.push(...result.workflow_runs.filter(run => (
        run.event === 'push'
        && run.head_branch === branch
        && typeof run.head_sha === 'string'
        && run.head_sha.toLowerCase() === commitSha
      )))

      const pages = Number.isSafeInteger(totalCount) ? Math.ceil(totalCount / perPage) : 1
      if (result.workflow_runs.length < perPage || page >= pages) break
    }

    const latestRun = runs
      .filter(run => (
        Number.isSafeInteger(run.id)
        && Number.isSafeInteger(run.run_number)
        && run.run_number > 0
        && Number.isSafeInteger(run.run_attempt)
        && run.run_attempt > 0
      ))
      .sort(compareRuns)
      .at(-1)

    if (!latestRun || latestRun.status !== 'completed' || latestRun.conclusion !== 'success') return null
    return { sha: commitSha, id: latestRun.id, attempt: latestRun.run_attempt }
  }

  async function download(run, destination) {
    if (
      !run
      || !validSha(run.sha)
      || !Number.isSafeInteger(run.id)
      || run.id < 1
      || !Number.isSafeInteger(run.attempt)
      || run.attempt < 1
      || typeof destination !== 'string'
      || destination.length === 0
      || basename(destination).length === 0
    ) {
      throw new Error('GitHub artifact download request is invalid.')
    }

    const sha = run.sha.toLowerCase()
    const expectedName = `message-workbench-deploy-windows-x64-${sha}-${run.attempt}.zip`
    const url = new URL(`${artifactRunsUrl}/${run.id}/artifacts?per_page=100`, apiBase)
    const artifactList = await apiJson(url, token)
    if (!Array.isArray(artifactList.artifacts)) {
      throw new Error('GitHub artifact response is invalid.')
    }

    const artifact = artifactList.artifacts.find(candidate => (
      candidate.name === expectedName
      && candidate.expired === false
      && candidate.workflow_run?.id === run.id
      && candidate.workflow_run?.head_branch === branch
      && candidate.workflow_run?.head_sha?.toLowerCase() === sha
      && Number.isSafeInteger(candidate.id)
      && candidate.id > 0
      && Number.isSafeInteger(candidate.size_in_bytes)
      && candidate.size_in_bytes > 0
      && candidate.size_in_bytes <= maxArtifactSize
      && typeof candidate.digest === 'string'
      && /^sha256:[a-f\d]{64}$/iu.test(candidate.digest)
    ))

    if (!artifact) throw new Error('GitHub artifact is unavailable or invalid.')

    const artifactUrl = new URL(`/repos/${repositoryPath}/actions/artifacts/${artifact.id}/zip`, apiBase)
    const redirectUrl = await fetchArtifactRedirect(artifactUrl, token)
    const absoluteDestination = resolve(destination)
    const tempPath = `${absoluteDestination}.${randomUUID()}.partial`

    try {
      await access(absoluteDestination).then(() => {
        throw new Error('GitHub artifact destination already exists.')
      }, error => {
        if (error.code !== 'ENOENT') throw new Error('GitHub artifact destination is unavailable.')
      })

      await mkdir(dirname(absoluteDestination), { recursive: true })
      await downloadStream(redirectUrl, tempPath, artifact.size_in_bytes, artifact.digest)
      await rename(tempPath, absoluteDestination)
    } catch {
      await rm(tempPath, { force: true }).catch(() => {})
      throw new Error('GitHub artifact download or verification failed.')
    }

    return absoluteDestination
  }

  return { head, testedRun, download }
}
