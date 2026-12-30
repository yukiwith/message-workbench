import { createHmac, timingSafeEqual } from 'node:crypto'
import { Agent, request as httpsRequest } from 'node:https'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as delay } from 'node:timers/promises'

const relay = 'https://ntfy.sh'
const requestTimeoutMs = 15_000
const streamTimeoutMs = 120_000
const maxEventSize = 32 * 1024
const topicPattern = /^[a-z\d_-]{32,160}$/iu
const keyPattern = /^[a-f\d]{64}$/iu
const secureAgent = new Agent({ keepAlive: true, rejectUnauthorized: true, proxyEnv: process.env })

function getTopic(topic, direction) {
  if (typeof topic !== 'string' || !topicPattern.test(topic)) throw new Error('Deployment event topic is invalid.')
  if (direction !== 'request' && direction !== 'result') throw new Error('Deployment event direction is invalid.')
  return `${topic}-${direction}`
}

function getKey(key) {
  if (typeof key !== 'string' || !keyPattern.test(key)) throw new Error('Deployment event key is invalid.')
  return Buffer.from(key, 'hex')
}

function createSignature(payload, key, topicPath) {
  return createHmac('sha256', key).update(`${topicPath}\n${JSON.stringify(payload)}`).digest('hex')
}

function verifyEnvelope(message, key, topicPath) {
  try {
    if (typeof message !== 'string' || message.length > maxEventSize) return undefined
    const envelope = JSON.parse(message)
    if (envelope?.version !== 1 || !envelope.payload || typeof envelope.payload !== 'object' || Array.isArray(envelope.payload)) return undefined
    if (typeof envelope.signature !== 'string' || !/^[a-f\d]{64}$/iu.test(envelope.signature)) return undefined
    const expected = Buffer.from(createSignature(envelope.payload, key, topicPath), 'hex')
    const received = Buffer.from(envelope.signature, 'hex')
    return timingSafeEqual(expected, received) ? envelope.payload : undefined
  } catch {
    return undefined
  }
}

function openResponse(url, { method = 'GET', body, signal, stream = false } = {}) {
  return new Promise((resolveResponse, rejectResponse) => {
    if (signal?.aborted) {
      rejectResponse(signal.reason ?? new Error('Deployment event stream stopped.'))
      return
    }

    const request = httpsRequest(url, {
      agent: secureAgent,
      method,
      signal,
      timeout: requestTimeoutMs,
      headers: body
        ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
        : undefined,
    }, response => {
      request.setTimeout(stream ? streamTimeoutMs : 0)
      resolveResponse(response)
    })
    request.once('timeout', () => request.destroy(new Error('Deployment event request timed out.')))
    request.once('error', () => rejectResponse(new Error('Deployment event service is unavailable.')))
    if (body) request.write(body)
    request.end()
  })
}

export async function publishDeploymentEvent({ topic, key }, direction, payload) {
  const topicPath = getTopic(topic, direction)
  const secret = getKey(key)
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Deployment event payload is invalid.')
  }

  const message = JSON.stringify({
    version: 1,
    payload,
    signature: createSignature(payload, secret, topicPath),
  })
  if (Buffer.byteLength(message) > maxEventSize) throw new Error('Deployment event payload is too large.')

  for (let attempt = 0; attempt < 3; attempt += 1) {
    let response
    try {
      response = await openResponse(`${relay}/${topicPath}`, {
        method: 'POST', body: message, signal: AbortSignal.timeout(requestTimeoutMs),
      })
    } catch {
      if (attempt === 2) throw new Error('Deployment event could not be published.')
      await delay(1000 * (attempt + 1))
      continue
    }

    response.resume()
    if (response.statusCode === 200 || response.statusCode === 201) return
    if (attempt < 2 && (response.statusCode === 429 || response.statusCode >= 500)) {
      const retryAfter = Number(response.headers['retry-after'])
      const wait = Number.isFinite(retryAfter) ? Math.min(30, Math.max(1, retryAfter)) : attempt + 1
      await delay(wait * 1000)
      continue
    }
    throw new Error(`Deployment event could not be published (HTTP ${response.statusCode}).`)
  }
}

export async function* subscribeDeploymentEvents({ topic, key }, direction, { signal, onConnected } = {}) {
  const topicPath = getTopic(topic, direction)
  const secret = getKey(key)
  let cursor = 'all'
  let attempt = 0

  while (!signal?.aborted) {
    const streamUrl = new URL(`${relay}/${topicPath}/json`)
    streamUrl.searchParams.set('since', cursor)
    let response

    try {
      response = await openResponse(streamUrl, { signal, stream: true })
      if (response.statusCode !== 200) {
        response.resume()
        throw new Error('Deployment event stream is unavailable.')
      }

      attempt = 0
      onConnected?.()
      let line = ''
      const decoder = new StringDecoder('utf8')
      for await (const chunk of response) {
        if (signal?.aborted) break
        line += decoder.write(chunk)
        let newline
        while ((newline = line.indexOf('\n')) !== -1) {
          const record = line.slice(0, newline).trim()
          line = line.slice(newline + 1)
          if (!record || record.length > maxEventSize) continue

          let event
          try {
            event = JSON.parse(record)
          } catch {
            continue
          }
          if (event?.event !== 'message') continue
          const payload = verifyEnvelope(event.message, secret, topicPath)
          if (!payload) continue
          if (typeof event.id === 'string' && event.id.length > 0) cursor = event.id
          yield payload
        }
        if (line.length > maxEventSize) {
          response.destroy()
          break
        }
      }
    } catch (error) {
      if (signal?.aborted) break
      if (error.message === 'Deployment event stream is unavailable.') response?.resume()
    }

    if (signal?.aborted) break
    attempt += 1
    const retryDelay = Math.min(30_000, 1000 * 2 ** Math.min(attempt - 1, 5))
    try {
      await delay(retryDelay, undefined, { signal })
    } catch {
      break
    }
  }
}
