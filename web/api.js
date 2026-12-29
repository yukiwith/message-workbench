export class ApiProblem extends Error {
  constructor(status, body) {
    super(body?.detail || '请求暂时无法完成。')
    this.name = 'ApiProblem'
    this.status = status
    this.code = body?.code || 'REQUEST_FAILED'
    this.detail = body?.detail || '请求暂时无法完成。'
    this.traceId = body?.traceId || null
    this.retryable = Boolean(body?.retryable)
    this.currentVersion = body?.currentVersion
  }
}

export function errorHasKnownNoWrite(error) {
  return error instanceof ApiProblem
    && (error.status < 500 || ['DB_BUSY', 'DISK_FULL', 'MAINTENANCE'].includes(error.code))
}

function transportError(message, cause) {
  const error = new Error(message, { cause })
  error.name = 'NetworkError'
  return error
}

async function readResponse(path, { method = 'GET', headers, body, signal, read }) {
  const deadline = AbortSignal.timeout(10_000)
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
  try {
    const response = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: requestSignal,
    })
    const content = await read(response)
    return { response, content }
  } catch (error) {
    if (signal?.aborted) throw error
    throw transportError(deadline.aborted ? '本机工作台响应超时。' : '没有读到完整的本机工作台响应。', error)
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export async function requestJson(path, {
  method = 'GET',
  body,
  csrfToken,
  idempotencyKey,
  confirmationToken,
  signal,
} = {}) {
  const headers = { Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (method !== 'GET' && csrfToken) headers['X-Workbench-CSRF'] = csrfToken
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
  if (confirmationToken) headers['X-Workbench-Confirmation'] = confirmationToken

  const { response, content } = await readResponse(path, { method, headers, body, signal, read: value => value.text() })
  const payload = parseJson(content)
  if (!response.ok) throw new ApiProblem(response.status, payload)
  if (response.status !== 204 && (payload === null || typeof payload !== 'object' || Array.isArray(payload))) {
    throw transportError('本机工作台没有返回可确认的结果。')
  }
  return { data: payload, status: response.status, retryAfter: Number(response.headers.get('Retry-After')) || undefined }
}

export async function requestBackupImport(path, file, { csrfToken, signal } = {}) {
  if (!file || typeof file.arrayBuffer !== 'function') throw new TypeError('请选择有效的备份文件。')
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/vnd.message-workbench.backup',
  }
  if (csrfToken) headers['X-Workbench-CSRF'] = csrfToken
  const deadline = AbortSignal.timeout(120_000)
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
  let response
  let content
  try {
    response = await fetch(path, {
      method: 'POST',
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      body: file,
      signal: requestSignal,
    })
    content = await response.text()
  } catch (error) {
    if (signal?.aborted) throw error
    throw transportError(deadline.aborted ? '备份文件上传超时。' : '没有收到完整的备份导入结果。', error)
  }
  const payload = parseJson(content)
  if (!response.ok) throw new ApiProblem(response.status, payload)
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw transportError('本机工作台没有返回可确认的导入结果。')
  }
  return { data: payload, status: response.status, retryAfter: Number(response.headers.get('Retry-After')) || undefined }
}

export async function requestJsonAttachment(path, { signal } = {}) {
  const { response, content } = await readResponse(path, {
    headers: { Accept: 'application/json' }, signal,
    read: value => value.ok ? value.blob() : value.text(),
  })
  if (!response.ok) throw new ApiProblem(response.status, parseJson(content))
  const attachment = response.headers.get('Content-Disposition')?.match(/^attachment;\s*filename="([^"/\\]+)"$/i)
  if (!attachment || response.headers.get('Content-Type')?.split(';')[0] !== 'application/json') {
    throw transportError('本机工作台没有返回可下载的 JSON。')
  }
  return { blob: content, filename: attachment[1] }
}

export function workspacePath(workspaceId, suffix = '') {
  return `/api/v1/workspaces/${encodeURIComponent(workspaceId)}${suffix}`
}

export function messagePath(workspaceId, messageId, suffix = '') {
  return workspacePath(workspaceId, `/messages/${encodeURIComponent(messageId)}${suffix}`)
}

export function itemPath(workspaceId, itemId, suffix = '') {
  return workspacePath(workspaceId, `/items/${encodeURIComponent(itemId)}${suffix}`)
}

export async function listAll(path, { query = {}, signal } = {}) {
  const parameters = new URLSearchParams(query)
  parameters.set('limit', '100')
  const items = []
  const seenCursors = new Set()
  let cursor = parameters.get('cursor')
  do {
    if (cursor) parameters.set('cursor', cursor)
    const { data } = await requestJson(`${path}?${parameters}`, { signal })
    if (!Array.isArray(data.items)) throw new Error('工作台没有返回可读取的列表。')
    items.push(...data.items)
    cursor = data.nextCursor
    if (seenCursors.has(cursor)) throw new Error('工作台返回了重复的分页位置。')
    if (cursor) seenCursors.add(cursor)
  } while (cursor)
  return items
}

export function createRequestKey() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
