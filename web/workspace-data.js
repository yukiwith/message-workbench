import { useEffect, useRef, useState } from 'react'
import { ApiProblem, createRequestKey, errorHasKnownNoWrite, requestJson, requestJsonAttachment, workspacePath } from './api.js'

const pendingStates = new Set(['queued', 'running'])
const operationStates = new Set([...pendingStates, 'succeeded', 'failed', 'blocked'])
const endpoints = { export: '/data-exports', purge: '/data-purges' }
const expiredExport = '下载链接已过期。请重新认证并生成导出。'
const unavailableExport = '此导出已失效。请重新认证并生成导出。'

export function hasPendingDataOperation(entry) {
  return Boolean(entry?.request || entry?.operationId || pendingStates.has(entry?.operation?.state))
}

function operationView(data, kind, expectedId) {
  if (typeof data?.id !== 'string' || !data.id || (expectedId && data.id !== expectedId)
      || data.type !== `data_${kind}` || !operationStates.has(data.state)) {
    throw new Error('工作台没有返回可确认的处理状态。')
  }
  if (kind === 'purge' && data.state === 'succeeded' && (!data.result?.counts || !data.result.auditId)) {
    throw new Error('工作台没有返回完整的清除结果。')
  }
  return data
}

function delay(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, milliseconds)
    function abort() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

function downloadFile({ blob, filename }) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function useWorkspaceData({ workspace, userId, csrfToken, operationCache, describeError, onPurgeSucceeded }) {
  const workspaceId = workspace?.id
  const canManage = workspace?.permissions?.includes('data:manage') === true
  const [retention, setRetention] = useState(null)
  const [retentionError, setRetentionError] = useState('')
  const [retentionReload, setRetentionReload] = useState(0)
  const [entries, setEntries] = useState(() => currentEntries())
  const [mode, setMode] = useState(null)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState(null)
  const [, setExpiryClock] = useState(0)
  const lifecycle = useRef(null)
  const processing = useRef(null)
  const reloadRetention = () => setRetentionReload(value => value + 1)

  useEffect(() => {
    if (!workspaceId) return undefined
    const controller = new AbortController()
    setRetentionError('')
    requestJson(workspacePath(workspaceId, '/data-retention'), { signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted) setRetention(data)
      })
      .catch(error => {
        if (controller.signal.aborted) return
        setRetention(null)
        setRetentionError(describeError(error))
      })
    return () => controller.abort()
  }, [workspaceId, retentionReload, describeError])

  useEffect(() => {
    const controller = new AbortController()
    lifecycle.current = controller
    return () => controller.abort()
  }, [workspaceId, csrfToken])

  useEffect(() => {
    if (!userId || !workspaceId || !canManage) return undefined
    const controller = new AbortController()
    const initial = operationCache.get(workspaceId) || {}
    requestJson(workspacePath(workspaceId, '/data-operations'), { signal: controller.signal })
      .then(({ data }) => {
        if (controller.signal.aborted) return
        const current = operationCache.get(workspaceId) || {}
        const next = { ...current }
        for (const kind of Object.keys(endpoints)) {
          // A request started after this read, or still awaiting acknowledgement, can be retried in this tab.
          if (current[kind] !== initial[kind] || current[kind]?.request) continue
          const operation = data[kind] ? operationView(data[kind], kind) : null
          // A freshly reopened page can resume through the same progress dialog.
          next[kind] = !operation ? null : current[kind]?.operation?.id === operation.id
            ? { operation }
            : { operationId: operation.id }
        }
        operationCache.set(workspaceId, next)
        setEntries(next)
      })
      .catch(() => { /* The operation buttons still work and remounting retries the read. */ })
    return () => controller.abort()
  }, [userId, workspaceId, canManage, operationCache])

  const exportResult = entries.export?.operation?.result
  const exportExpiresAt = Date.parse(exportResult?.expiresAt)
  const exportWarning = entries.export?.warning || (entries.export?.operation?.state === 'succeeded' && (
    exportExpiresAt <= Date.now() ? expiredExport : !exportResult?.downloadUrl ? unavailableExport : ''
  ))
  const exportReady = Boolean(exportResult?.downloadUrl && !exportWarning)

  useEffect(() => {
    if (!exportReady || !Number.isFinite(exportExpiresAt)) return undefined
    const timer = setTimeout(() => setExpiryClock(Date.now()), Math.max(0, exportExpiresAt - Date.now()) + 1)
    return () => clearTimeout(timer)
  }, [exportReady, exportExpiresAt])

  function currentEntries() {
    return operationCache.get(workspaceId) || {}
  }

  function remember(kind, entry) {
    const next = { ...currentEntries(), [kind]: entry }
    operationCache.set(workspaceId, next)
    setEntries(next)
  }

  function show(kind) {
    if (!canManage || processing.current) return
    setFeedback(null)
    setMode(hasPendingDataOperation(entries[kind]) ? `${kind}-running` : kind)
  }

  const kind = mode?.split('-')[0]
  const canClose = !busy || (mode?.endsWith('-running') && Boolean(entries[kind]?.operation?.id || entries[kind]?.operationId))

  function close() {
    if (processing.current && !canClose) return
    setMode(null)
    setFeedback(null)
  }

  async function run(kind, task) {
    const signal = lifecycle.current?.signal
    if (!canManage || processing.current || !signal || signal.aborted) return
    processing.current = kind
    setBusy(true)
    setFeedback(null)
    try {
      await task(signal)
    } finally {
      processing.current = null
      if (!signal.aborted) setBusy(false)
    }
  }

  async function follow(kind, initial, signal) {
    let reply = initial
    const deadline = Date.now() + 30_000
    let operation
    while (true) {
      operation = operationView(reply.data, kind, operation?.id)
      signal.throwIfAborted()
      remember(kind, { operation })
      if (!pendingStates.has(operation.state)) break
      if (Date.now() >= deadline) throw new Error('工作台仍在处理。可以继续查询这次操作。')
      await delay((reply.retryAfter || 2) * 1000, signal)
      reply = await requestJson(workspacePath(workspaceId, `/operations/${encodeURIComponent(operation.id)}`), { signal })
    }

    if (operation.state !== 'succeeded') {
      setFeedback({ kind, tone: 'danger', message: operation.problem?.detail || '工作台未能完成这次操作。' })
      return
    }
    if (kind === 'purge') {
      const exportEntry = currentEntries().export
      if (exportEntry?.operation?.result?.downloadUrl && Date.parse(exportEntry.operation.updatedAt) <= Date.parse(operation.updatedAt)) {
        remember('export', { ...exportEntry, warning: unavailableExport })
      }
      setRetention(null)
      reloadRetention()
      onPurgeSucceeded?.(workspaceId, operation.updatedAt)
    }
    setMode(current => current === `${kind}-running` ? (kind === 'purge' ? 'purge-result' : 'export-ready') : current)
  }

  async function send(kind, request, signal, retrying = false) {
    let reply
    try {
      reply = await requestJson(workspacePath(workspaceId, endpoints[kind]), {
        method: 'POST', csrfToken, idempotencyKey: request.key, confirmationToken: request.token,
        body: request.body, signal,
      })
      operationView(reply.data, kind)
    } catch (error) {
      if (signal.aborted) return
      const rejected = retrying
        ? error instanceof ApiProblem && ['REAUTH_REQUIRED', 'INVALID_INPUT'].includes(error.code)
        : errorHasKnownNoWrite(error)
      if (rejected) {
        remember(kind, null)
        setMode(kind)
        setFeedback({ kind, tone: 'danger', message: describeError(error) })
      } else {
        setFeedback({ kind, tone: 'warning', message: error instanceof ApiProblem
          ? `提交结果尚未确认。${describeError(error)}` : '提交结果尚未确认。请重试确认这次提交。' })
      }
      return
    }
    try {
      await follow(kind, reply, signal)
    } catch (error) {
      if (!signal.aborted) setFeedback({ kind, tone: 'warning', message: describeError(error) })
    }
  }

  function confirm({ password, confirmName }) {
    const kind = mode
    if (kind !== 'export' && kind !== 'purge') return
    return run(kind, async signal => {
      let token
      try {
        const { data } = await requestJson('/api/v1/session/reauth', {
          method: 'POST', csrfToken, signal, body: { workspaceId, purpose: `data_${kind}`, password },
        })
        signal.throwIfAborted()
        token = data.confirmationToken
        if (!token) throw new Error('未取得确认凭证，请重新验证登录口令。')
      } catch (error) {
        if (!signal.aborted) {
          const wrongPassword = error instanceof ApiProblem && error.code === 'INVALID_CREDENTIALS'
          setFeedback({
            kind,
            tone: 'danger',
            field: wrongPassword ? 'password' : undefined,
            message: wrongPassword ? '口令不正确，请重新输入。' : describeError(error),
          })
        }
        return
      }
      const request = {
        key: createRequestKey(), token,
        body: kind === 'purge' ? { scope: 'workspace', confirmName } : { format: 'json' },
      }
      remember(kind, { request })
      setMode(`${kind}-running`)
      await send(kind, request, signal)
    })
  }

  function retry(kind) {
    const entry = currentEntries()[kind]
    if (!hasPendingDataOperation(entry) || (processing.current && processing.current !== kind)) return
    setMode(`${kind}-running`)
    return run(kind, async signal => {
      if (entry.request) {
        await send(kind, entry.request, signal, true)
        return
      }
      try {
        const id = entry.operation?.id || entry.operationId
        const reply = await requestJson(workspacePath(workspaceId, `/operations/${encodeURIComponent(id)}`), { signal })
        operationView(reply.data, kind, id)
        await follow(kind, reply, signal)
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof ApiProblem && error.status === 404) {
          remember(kind, null)
          setFeedback({ kind, tone: 'warning', message: '无法查询这次操作。请核对权限或审计记录。' })
        } else {
          setFeedback({ kind, tone: 'warning', message: describeError(error) })
        }
      }
    })
  }

  function download() {
    if (!exportReady) return
    return run('export', async signal => {
      const suffix = `/data-exports/${encodeURIComponent(entries.export.operation.id)}/download`
      try {
        const file = await requestJsonAttachment(workspacePath(workspaceId, suffix), { signal })
        signal.throwIfAborted()
        downloadFile(file)
        setFeedback({ kind: 'export', tone: 'success', message: '已开始下载 JSON。' })
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof ApiProblem && [403, 404].includes(error.status)) {
          const warning = exportExpiresAt <= Date.now() ? expiredExport : unavailableExport
          remember('export', { ...entries.export, warning })
          setMode(null)
        } else {
          setFeedback({ kind: 'export', tone: 'danger', message: describeError(error) })
        }
      }
    })
  }

  return {
    retention, retentionError, reloadRetention,
    canManage, entries, exportReady, exportWarning, show, retry, download, processingKind: processing.current,
    dialog: {
      mode: canManage ? mode : null, workspace, operation: entries[kind]?.operation, busy, canClose,
      feedback: mode === 'export-ready' && exportWarning ? { tone: 'warning', message: exportWarning } : feedback,
      canRetry: hasPendingDataOperation(entries[kind]),
      retryLabel: entries[kind]?.request ? '重试确认提交' : '重试查询',
      onClose: close, onConfirm: confirm, onRetry: () => retry(kind), onDownload: exportReady ? download : undefined,
    },
  }
}
