import { randomUUID } from 'node:crypto'
import { publishDeploymentEvent, subscribeDeploymentEvents } from './local-deploy-events.mjs'

const topic = process.env.WORKBENCH_CD_TOPIC
const key = process.env.WORKBENCH_CD_KEY
const buildAttempt = Number(process.env.WORKBENCH_CD_BUILD_ATTEMPT)
const repository = process.env.GITHUB_REPOSITORY
const branch = process.env.GITHUB_REF_NAME
const sha = process.env.GITHUB_SHA
const runId = Number(process.env.GITHUB_RUN_ID)
const attempt = Number(process.env.GITHUB_RUN_ATTEMPT)
const shaPattern = /^(?:[a-f\d]{40}|[a-f\d]{64})$/iu
const topicPattern = /^[a-z\d_-]{32,160}$/iu
const keyPattern = /^[a-f\d]{64}$/iu

if (
  !topicPattern.test(topic ?? '')
  || !keyPattern.test(key ?? '')
  || typeof repository !== 'string'
  || !/^[a-z\d_.-]+\/[a-z\d_.-]+$/iu.test(repository)
  || typeof branch !== 'string'
  || branch.length === 0
  || branch.length > 255
  || !shaPattern.test(sha ?? '')
  || !Number.isSafeInteger(runId)
  || runId < 1
  || !Number.isSafeInteger(attempt)
  || attempt < 1
  || !Number.isSafeInteger(buildAttempt)
  || buildAttempt < 1
  || buildAttempt > attempt
) {
  console.error('Local CD requires a complete, valid successful workflow context.')
  process.exitCode = 1
} else {
  const config = { topic, key }
  const requestId = randomUUID()
  const normalizedSha = sha.toLowerCase()
  const expiresAt = Date.now() + 15 * 60 * 1000
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), expiresAt - Date.now())

  try {
    const responsePromise = (async () => {
      for await (const response of subscribeDeploymentEvents(config, 'result', { signal: controller.signal })) {
        if (
          response.type === 'result'
          && response.requestId === requestId
          && response.sha === normalizedSha
          && response.runId === runId
          && response.attempt === attempt
        ) {
          return response
        }
      }
      return undefined
    })()

    await publishDeploymentEvent(config, 'request', {
      type: 'deploy',
      requestId,
      repository,
      branch,
      sha: normalizedSha,
      runId,
      attempt,
      buildAttempt,
      expiresAt,
    })
    console.log(`Deployment requested for ${normalizedSha}. Waiting for the Windows workbench.`)

    const response = await responsePromise
    if (response?.status === 'deployed') {
      console.log(`Local CD deployed ${normalizedSha}.`)
      process.exitCode = 0
    } else if (response?.status === 'failed' || response?.status === 'superseded') {
      console.error(`Local CD reported ${response.status} for ${normalizedSha}.`)
      process.exitCode = 1
    } else {
      console.error(`Local CD did not deploy ${normalizedSha} before the result deadline.`)
      process.exitCode = 1
    }
  } catch {
    console.error(`Local CD could not confirm deployment of ${normalizedSha}.`)
    process.exitCode = 1
  } finally {
    clearTimeout(timeout)
    controller.abort()
  }
}
