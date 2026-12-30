import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ApiProblem, createRequestKey, errorHasKnownNoWrite, itemPath, messagePath, requestJson, workspacePath } from './api.js'
import { WorkbenchBoard } from './board.jsx'
import { CalendarPage } from './calendar.jsx'
import { ChannelsPage } from './connections.jsx'
import { MessageComposer, ReviewDialog } from './dialogs.jsx'
import { MessageInspector } from './inspector.jsx'
import { LocalSetupPage, WorkspaceSettingsPage } from './local-settings.jsx'
import { LoginPage } from './login.jsx'
import { RecoveryWorkbench } from './recovery-view.jsx'
import { ConversationQueryPage, SystemSettingsPage } from './system-panels.jsx'
import { AppearanceSettings } from './appearance/AppearanceSettings.jsx'
import { normalizeAppearance, readLegacyAppearance, readLegacyWorkspacePreference } from './appearance/preferences.js'
import { WorkbenchMotion } from './motion/WorkbenchMotion.jsx'
import { dateTimeLocalToIso, formatDateTimeLocal } from './time.js'
import {
  GroupedSettings, InboxStats, MessageQueue, PageHeading, QueueEmpty, WorkbenchFrame,
  queueSections, settingsSections, workbenchSections,
} from './workbench.jsx'
import './prototype.css'
import './styles.css'
import './system-interface.css'

const PAGE_SIZE = 20
const emptyFilters = { q: '', source: '', state: '' }
const settingsRoutes = {
  setup: 'config/local', channels: 'config/channels', query: 'config/query',
  workspace: 'settings/workspace', appearance: 'settings/appearance', system: 'settings/system',
}
const settingsSectionsByPath = new Map(Object.entries(settingsRoutes).map(([section, path]) => [path, section]))

function currentWorkbenchRoute() {
  const [first, second, third, fourth] = window.location.hash.slice(1).split('/')
  const grouped = first === 'config' || first === 'settings'
  const candidate = grouped
    ? settingsSectionsByPath.get(first + '/' + second) || (first === 'config' ? 'setup' : 'workspace')
    : first
  const detail = grouped ? third : second
  const groupId = grouped ? fourth : third
  const section = workbenchSections.has(candidate) ? candidate : 'board'
  const route = { section, messageId: '', groupConnectionId: '' }
  try {
    if (section === 'channels' && detail === 'groups' && groupId) {
      route.groupConnectionId = decodeURIComponent(groupId)
    } else if (detail && (section === 'board' || queueSections.has(section))) {
      route.messageId = decodeURIComponent(detail)
    }
  } catch { /* An invalid detail link still opens the section. */ }
  return route
}

function writeWorkbenchRoute(section, detailId = '', replace = false) {
  const detailPath = section === 'channels' ? '/groups/' : '/'
  const hash = '#' + (settingsRoutes[section] || section) + (detailId ? detailPath + encodeURIComponent(detailId) : '')
  if (window.location.hash !== hash) {
    window.history[replace ? 'replaceState' : 'pushState'](null, '', hash)
  }
}

function messageRowForItem(item) {
  return {
    id: item.messageId, title: item.title, snippet: item.snippet, source: item.source,
    receivedAt: item.receivedAt, processingState: 'settled', itemKind: item.kind,
    itemState: item.kind === 'todo' ? item.completionState : item.readAt ? 'read' : 'unread',
  }
}

function emptyMessageDraft() {
  return { key: createRequestKey(), text: '', occurredAtLocal: '' }
}

function emptyItemForm() {
  return {
    kind: 'todo',
    title: '',
    action: '',
    dueAtLocal: '',
    dueAtTouched: false,
    assigneeName: '',
    assigneeTouched: false,
    summary: '',
    priority: '',
    startAtLocal: '',
    startAtTouched: false,
    endAtLocal: '',
    endAtTouched: false,
  }
}

function itemFormFromView(item, timeZone) {
  const form = emptyItemForm()
  if (!item) return form
  return {
    ...form,
    kind: item.kind || 'todo',
    title: item.title || '',
    action: item.action || '',
    dueAtLocal: formatDateTimeLocal(item.dueAt, timeZone),
    assigneeName: item.assignee?.displayName || '',
    summary: item.summary || '',
    priority: item.priority || '',
    startAtLocal: formatDateTimeLocal(item.startAt, timeZone),
    endAtLocal: formatDateTimeLocal(item.endAt, timeZone),
  }
}

function itemText(value, field, limit, required = true) {
  const text = value.trim()
  if (required && !text) throw new Error(`请填写${field}。`)
  if ([...text].length > limit) throw new Error(`${field}不能超过 ${limit} 个字符。`)
  return text
}

function problemMessage(error) {
  if (error instanceof ApiProblem) {
    if (error.code === 'LOGIN_REQUIRED') return '登录状态已失效，请重新登录。'
    if (error.code === 'CSRF_FAILED') return '安全校验已过期，请重新登录后再试。'
    if (error.code === 'VERSION_CONFLICT') return '内容已被其他操作更新。已重新读取当前版本，请核对后再提交。'
    if (error.code === 'MODEL_DISABLED') return '模型整理已关闭，原文保留为待人工复核。'
    if (error.code === 'CANDIDATE_STALE') return '待确认内容已更新，请重新打开原文核对。'
    if (error.code === 'IDEMPOTENCY_CONFLICT') return '提交键与已有请求内容不一致。请保留当前草稿并重新开始一次提交。'
    if (error.code === 'NOT_FOUND') return '这条内容当前不可查看，或已被移出当前工作区。'
    return error.detail
  }
  return error?.message || '请求暂时无法完成，请稍后重试。'
}

function isValidReceipt(receipt) {
  return Boolean(receipt
    && typeof receipt.messageId === 'string'
    && receipt.messageId.trim()
    && typeof receipt.receivedAt === 'string'
    && !Number.isNaN(Date.parse(receipt.receivedAt))
    && ['queued', 'extracting', 'review_required', 'settled'].includes(receipt.processingState)
    && typeof receipt.duplicate === 'boolean')
}

async function loadAccountPreferences(userId, csrfToken, availableWorkspaces) {
  const { data: stored } = await requestJson('/api/v1/account/preferences')
  const accessible = new Set(availableWorkspaces.map(workspace => workspace.id))
  const legacyWorkspaceId = readLegacyWorkspacePreference()
  const initialWorkspaceId = accessible.has(stored.workspaceId)
    ? stored.workspaceId
    : accessible.has(legacyWorkspaceId)
      ? legacyWorkspaceId
      : availableWorkspaces[0]?.id || null
  const legacyAppearance = stored.appearance === null ? readLegacyAppearance(userId) : null
  let preferences = {
    appearance: stored.appearance === null ? null : normalizeAppearance(stored.appearance),
    workspaceId: stored.workspaceId,
  }
  let migrationError = null
  const importedFields = { importIfMissing: true }
  if (stored.appearance === null && legacyAppearance) importedFields.appearance = legacyAppearance
  if (stored.workspaceId === null && initialWorkspaceId) importedFields.workspaceId = initialWorkspaceId

  if (Object.keys(importedFields).length > 1) {
    try {
      const { data } = await requestJson('/api/v1/account/preferences', {
        method: 'PATCH', body: importedFields, csrfToken,
      })
      preferences = {
        appearance: data.appearance === null ? null : normalizeAppearance(data.appearance),
        workspaceId: data.workspaceId,
      }
    } catch (error) {
      migrationError = error
    }
  }

  return {
    userId,
    appearance: preferences.appearance || legacyAppearance,
    workspaceId: accessible.has(preferences.workspaceId) ? preferences.workspaceId : initialWorkspaceId,
    migrationError,
  }
}

function App({ returningFromRecovery }) {
  const [authStatus, setAuthStatus] = useState('checking')
  const [session, setSession] = useState(null)
  const [workspaces, setWorkspaces] = useState([])
  const [workspaceId, setWorkspaceId] = useState('')
  const [accountPreferences, setAccountPreferences] = useState(null)
  const [authError, setAuthError] = useState('')
  const [deleteNotice, setDeleteNotice] = useState(null)
  const [authReload, setAuthReload] = useState(0)
  const [system, setSystem] = useState(null)
  const [systemError, setSystemError] = useState('')
  const [systemReload, setSystemReload] = useState(0)
  const [section, setSection] = useState('board')
  const [groupConnectionId, setGroupConnectionId] = useState('')
  const [calendarDay, setCalendarDay] = useState('')
  const [messages, setMessages] = useState([])
  const [listLoading, setListLoading] = useState(false)
  const [listError, setListError] = useState('')
  const [filters, setFilters] = useState(emptyFilters)
  const [searchDraft, setSearchDraft] = useState('')
  const [overview, setOverview] = useState(null)
  const [overviewError, setOverviewError] = useState('')
  const [cursorStack, setCursorStack] = useState([null])
  const [pageIndex, setPageIndex] = useState(0)
  const [nextCursor, setNextCursor] = useState(null)
  const [selectedMessageId, setSelectedMessageId] = useState('')
  const [inspecting, setInspecting] = useState(false)
  const [detail, setDetail] = useState(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [detailReload, setDetailReload] = useState(0)
  const [listReload, setListReload] = useState(0)
  const [composeOpen, setComposeOpen] = useState(false)
  const [messageDraft, setMessageDraft] = useState(emptyMessageDraft)
  const [receiptAttempts, setReceiptAttempts] = useState([])
  const [activeReceiptId, setActiveReceiptId] = useState('')
  const [receiptError, setReceiptError] = useState('')
  const [receiptBusy, setReceiptBusy] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [reviewForm, setReviewForm] = useState(emptyItemForm)
  const [reviewAttempt, setReviewAttempt] = useState(null)
  const [reviewBusy, setReviewBusy] = useState(false)
  const [reviewError, setReviewError] = useState('')
  const [reviewNotice, setReviewNotice] = useState('')
  const [actionBusy, setActionBusy] = useState(false)
  const [actionError, setActionError] = useState('')
  const scopeRef = useRef({ generation: 0, workspaceId: '' })
  const sessionGenerationRef = useRef(0)
  const activeSessionRef = useRef(null)
  const activeSessionGenerationRef = useRef(0)
  const workspacePreferenceSequenceRef = useRef(0)
  const workspacePreferencePendingRef = useRef(0)
  const workspacePreferenceQueueRef = useRef(Promise.resolve())
  const selectedMessageRef = useRef('')
  const receiptAttemptsRef = useRef(receiptAttempts)
  const extractionAttemptRef = useRef(null)
  const dataOperationsRef = useRef(new Map())
  const listRequestRef = useRef(0)
  const detailRequestRef = useRef(0)

  const workspace = workspaces.find(item => item.id === workspaceId) || null
  const timeZone = workspace?.timeZone || 'Asia/Shanghai'
  const permissions = Array.isArray(workspace?.permissions) ? workspace.permissions : []
  const canReview = Boolean((session?.user?.id && detail?.ownerUserId === session.user.id) || permissions.includes('items:review'))
  const canProcess = Boolean((session?.user?.id && detail?.ownerUserId === session.user.id) || permissions.includes('items:process'))
  const activeReceipt = receiptAttempts.find(attempt => attempt.key === activeReceiptId) || null
  receiptAttemptsRef.current = receiptAttempts
  const currentCursor = cursorStack[pageIndex] || null

  const chooseMessage = useCallback(messageId => {
    selectedMessageRef.current = messageId
    setSelectedMessageId(messageId)
    if (!messageId) setInspecting(false)
    setReviewOpen(false)
    setReviewAttempt(null)
    setReviewError('')
    setReviewNotice('')
    setReviewBusy(false)
    setActionBusy(false)
    setActionError('')
  }, [])

  const isCurrentMessage = useCallback((messageId, expectedWorkspaceId, expectedGeneration) => (
    selectedMessageRef.current === messageId
      && scopeRef.current.workspaceId === expectedWorkspaceId
      && scopeRef.current.generation === expectedGeneration
  ), [])

  const clearWorkspaceData = useCallback((nextSection = 'board', { messageId = '', groupConnectionId = '' } = {}) => {
    setMessages([])
    setListError('')
    setOverview(null)
    setOverviewError('')
    chooseMessage(messageId)
    setInspecting(Boolean(messageId))
    setDetail(null)
    setDetailError('')
    setListReload(value => value + 1)
    setComposeOpen(false)
    setMessageDraft(emptyMessageDraft())
    setReceiptAttempts([])
    setActiveReceiptId('')
    setReceiptError('')
    setReceiptBusy(false)
    setFilters(emptyFilters)
    setSearchDraft('')
    setCursorStack([null])
    setPageIndex(0)
    setNextCursor(null)
    setSection(nextSection)
    setGroupConnectionId(groupConnectionId)
    setCalendarDay('')
  }, [chooseMessage])

  const fetchWorkspaces = useCallback(async () => {
    const all = []
    let cursor = null
    do {
      const query = new URLSearchParams({ limit: '100' })
      if (cursor) query.set('cursor', cursor)
      const { data } = await requestJson(`/api/v1/workspaces?${query.toString()}`)
      all.push(...(data?.items || []))
      cursor = data?.nextCursor || null
    } while (cursor)
    return all
  }, [])

  const activateSession = useCallback(async currentSession => {
    const sessionGeneration = ++sessionGenerationRef.current
    const available = await fetchWorkspaces()
    const preferences = await loadAccountPreferences(currentSession.user.id, currentSession.csrfToken, available)
    if (sessionGenerationRef.current !== sessionGeneration) return
    const selected = preferences.workspaceId || ''
    scopeRef.current = { generation: scopeRef.current.generation + 1, workspaceId: selected }
    dataOperationsRef.current = new Map()
    activeSessionRef.current = currentSession
    activeSessionGenerationRef.current = sessionGeneration
    workspacePreferenceSequenceRef.current = 0
    workspacePreferencePendingRef.current = 0
    workspacePreferenceQueueRef.current = Promise.resolve()
    setSession(currentSession)
    setWorkspaces(available)
    setWorkspaceId(selected)
    setAccountPreferences({ userId: preferences.userId, appearance: preferences.appearance })
    setAuthStatus('signedIn')
    setAuthError(preferences.migrationError
      ? `旧浏览器偏好尚未同步到 SQLite，已保留原设置。下次登录会重试。${problemMessage(preferences.migrationError)}`
      : '')
    const route = currentWorkbenchRoute()
    clearWorkspaceData(route.section, route)
    writeWorkbenchRoute(route.section, route.groupConnectionId || route.messageId, true)
  }, [clearWorkspaceData, fetchWorkspaces])

  useEffect(() => {
    let active = true
    setAuthStatus('checking')
    requestJson('/api/v1/session').then(async ({ data }) => {
      if (!active) return
      await activateSession(data)
    }).catch(error => {
      if (!active) return
      if (error instanceof ApiProblem && error.status === 401) {
        sessionGenerationRef.current += 1
        activeSessionRef.current = null
        setSession(null)
        setWorkspaces([])
        setWorkspaceId('')
        setAccountPreferences(null)
        setAuthStatus('signedOut')
        setAuthError('')
      } else {
        setAuthStatus('unavailable')
        setAuthError(problemMessage(error))
      }
    })
    return () => { active = false }
  }, [activateSession, authReload])

  const signIn = useCallback(async credentials => {
    setAuthError('')
    try {
      const { data } = await requestJson('/api/v1/session', { method: 'POST', body: credentials })
      await activateSession(data)
    } catch (error) {
      if (error instanceof ApiProblem && error.status === 401) {
        setAuthError('账号或口令无效，请核对后重试。')
      } else {
        setAuthError(problemMessage(error))
      }
      throw error
    }
  }, [activateSession])

  useEffect(() => {
    setSystemError('')
    if (authStatus !== 'signedIn') {
      setSystem(null)
      return undefined
    }
    const controller = new AbortController()
    requestJson('/api/v1/system/settings', { signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted) setSystem(data)
      })
      .catch(error => {
        if (!controller.signal.aborted) setSystemError(problemMessage(error))
      })
    return () => controller.abort()
  }, [authStatus, session?.user?.id, systemReload])

  const reloadSystem = () => setSystemReload(value => value + 1)

  async function saveAppearancePreference(appearance) {
    const currentSession = session
    const userId = currentSession?.user?.id
    const sessionGeneration = activeSessionGenerationRef.current
    if (!userId || activeSessionRef.current !== currentSession) throw new Error('请重新登录后保存外观设置。')
    const { data } = await requestJson('/api/v1/account/preferences', {
      method: 'PATCH', body: { appearance }, csrfToken: currentSession.csrfToken,
    })
    if (sessionGenerationRef.current !== sessionGeneration || activeSessionRef.current !== currentSession) {
      throw new Error('登录账号已切换，请重新检查外观设置。')
    }
    const savedAppearance = data.appearance === null ? null : normalizeAppearance(data.appearance)
    setAccountPreferences(previous => previous?.userId === userId ? {
      ...previous,
      appearance: savedAppearance,
    } : previous)
    return savedAppearance
  }

  const logout = useCallback(async () => {
    const currentSession = session
    const finishLogout = () => {
      sessionGenerationRef.current += 1
      activeSessionRef.current = null
      workspacePreferenceSequenceRef.current += 1
      workspacePreferencePendingRef.current = 0
      scopeRef.current = { generation: scopeRef.current.generation + 1, workspaceId: '' }
      dataOperationsRef.current = new Map()
      clearWorkspaceData()
      writeWorkbenchRoute('board', '', true)
      setSession(null)
      setWorkspaces([])
      setWorkspaceId('')
      setAccountPreferences(null)
      setAuthStatus('signedOut')
      setAuthError('')
    }
    try {
      await requestJson('/api/v1/session', { method: 'DELETE', csrfToken: currentSession?.csrfToken })
      finishLogout()
    } catch (error) {
      if (error instanceof ApiProblem && error.status === 401) finishLogout()
      else setAuthError(`退出结果未确认。${problemMessage(error)}`)
    }
  }, [clearWorkspaceData, session])

  function switchWorkspace(nextId, nextSection = section === 'board' || settingsSections.has(section) ? section : 'inbox') {
    const currentSession = session
    const userId = currentSession?.user?.id
    const sessionGeneration = activeSessionGenerationRef.current
    if (!nextId || !userId || activeSessionRef.current !== currentSession) return
    if (nextId === workspaceId && workspacePreferencePendingRef.current === 0) return
    const sequence = ++workspacePreferenceSequenceRef.current
    workspacePreferencePendingRef.current += 1

    const persistWorkspace = async () => {
      if (sequence !== workspacePreferenceSequenceRef.current
          || sessionGenerationRef.current !== sessionGeneration
          || activeSessionRef.current !== currentSession) return
      const { data } = await requestJson('/api/v1/account/preferences', {
        method: 'PATCH', body: { workspaceId: nextId }, csrfToken: currentSession.csrfToken,
      })
      if (sessionGenerationRef.current !== sessionGeneration || activeSessionRef.current !== currentSession) return
      if (data.workspaceId !== nextId) throw new Error('工作台没有确认所选工作区。')
      scopeRef.current = { generation: scopeRef.current.generation + 1, workspaceId: nextId }
      setWorkspaceId(nextId)
      clearWorkspaceData(nextSection)
      writeWorkbenchRoute(nextSection, '', true)
      setAuthError(message => message.startsWith('工作区偏好保存失败。') ? '' : message)
    }
    const queuedSave = workspacePreferenceQueueRef.current.catch(() => {}).then(persistWorkspace)
    const trackedSave = queuedSave.finally(() => {
      if (activeSessionGenerationRef.current === sessionGeneration) {
        workspacePreferencePendingRef.current = Math.max(0, workspacePreferencePendingRef.current - 1)
      }
    })
    workspacePreferenceQueueRef.current = trackedSave.catch(() => {})
    trackedSave.catch(error => {
      if (sequence !== workspacePreferenceSequenceRef.current
          || sessionGenerationRef.current !== sessionGeneration
          || activeSessionRef.current !== currentSession) return
      setAuthError(`工作区偏好保存失败。${problemMessage(error)}`)
    })
  }

  async function createWorkspace(body, idempotencyKey) {
    const { data } = await requestJson('/api/v1/workspaces', {
      method: 'POST', body, idempotencyKey, csrfToken: session?.csrfToken,
    })
    setWorkspaces(previous => [...previous.filter(space => space.id !== data.id), data])
    switchWorkspace(data.id, 'board')
  }

  useEffect(() => {
    if (authStatus !== 'signedIn' || !workspaceId || !queueSections.has(section)) return undefined
    const controller = new AbortController()
    const scope = { ...scopeRef.current }
    const requestNumber = ++listRequestRef.current
    const query = new URLSearchParams({ limit: String(PAGE_SIZE) })
    if (currentCursor) query.set('cursor', currentCursor)
    if (filters.q) query.set('q', filters.q)
    if (filters.source) query.set('source', filters.source)
    const stateFilter = section === 'review' ? 'review_required' : filters.state
    if (stateFilter) query.set('state', stateFilter)
    const itemKind = section === 'todos' ? 'todo' : section === 'notices' ? 'notification' : null
    if (itemKind) query.set('kind', itemKind)

    setListLoading(true)
    setListError('')
    setNextCursor(null)
    const resource = itemKind ? '/items' : '/messages'
    requestJson(`${workspacePath(workspaceId, resource)}?${query.toString()}`, { signal: controller.signal })
      .then(({ data }) => {
        if (controller.signal.aborted
            || requestNumber !== listRequestRef.current
            || scopeRef.current.generation !== scope.generation
            || scopeRef.current.workspaceId !== workspaceId) return
        const items = Array.isArray(data?.items) ? data.items : []
        const rows = itemKind ? items.map(messageRowForItem) : items
        setMessages(rows)
        setNextCursor(data?.nextCursor || null)
        if (!selectedMessageRef.current && rows.length > 0) chooseMessage(rows[0].id)
      })
      .catch(error => {
        if (controller.signal.aborted || error?.name === 'AbortError') return
        if (requestNumber !== listRequestRef.current
            || scopeRef.current.generation !== scope.generation
            || scopeRef.current.workspaceId !== workspaceId) return
        setListError(problemMessage(error))
      })
      .finally(() => {
        if (!controller.signal.aborted
            && requestNumber === listRequestRef.current
            && scopeRef.current.generation === scope.generation) setListLoading(false)
      })
    return () => controller.abort()
  }, [authStatus, workspaceId, section, filters, currentCursor, listReload, chooseMessage])

  useEffect(() => {
    if (authStatus !== 'signedIn' || !workspaceId) return undefined
    const controller = new AbortController()
    const scope = { ...scopeRef.current }
    setOverviewError('')
    requestJson(workspacePath(workspaceId, '/inbox-overview'), { signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted && scopeRef.current.generation === scope.generation) setOverview(data)
      })
      .catch(error => {
        if (!controller.signal.aborted && scopeRef.current.generation === scope.generation) {
          setOverview(null)
          setOverviewError(problemMessage(error))
        }
      })
    return () => controller.abort()
  }, [authStatus, workspaceId, listReload])

  useEffect(() => {
    if (authStatus !== 'signedIn' || !workspaceId || !selectedMessageId) {
      setDetail(null)
      setDetailLoading(false)
      setDetailError('')
      return undefined
    }
    const controller = new AbortController()
    const scope = { ...scopeRef.current }
    const requestNumber = ++detailRequestRef.current
    setDetail(previous => previous?.id === selectedMessageId ? previous : null)
    setDetailLoading(true)
    setDetailError('')
    requestJson(messagePath(workspaceId, selectedMessageId), { signal: controller.signal })
      .then(async ({ data }) => {
        let full = data
        if (!full?.item && full?.itemId) {
          try {
            const { data: item } = await requestJson(itemPath(workspaceId, full.itemId), { signal: controller.signal })
            full = { ...full, item }
          } catch (error) {
            if (error?.name === 'AbortError') throw error
          }
        }
        if (controller.signal.aborted
            || requestNumber !== detailRequestRef.current
            || scopeRef.current.generation !== scope.generation
            || scopeRef.current.workspaceId !== workspaceId) return
        setDetail(full)
      })
      .catch(error => {
        if (controller.signal.aborted || error?.name === 'AbortError') return
        if (requestNumber !== detailRequestRef.current
            || selectedMessageRef.current !== selectedMessageId
            || scopeRef.current.generation !== scope.generation
            || scopeRef.current.workspaceId !== workspaceId) return
        setDetail(null)
        setDetailError(problemMessage(error))
      })
      .finally(() => {
        if (!controller.signal.aborted
            && requestNumber === detailRequestRef.current
            && selectedMessageRef.current === selectedMessageId
            && scopeRef.current.generation === scope.generation) setDetailLoading(false)
      })
    return () => controller.abort()
  }, [authStatus, workspaceId, selectedMessageId, detailReload])

  const updateReceiptAttempt = useCallback((key, changes) => {
    setReceiptAttempts(current => current.map(attempt => attempt.key === key ? { ...attempt, ...changes } : attempt))
  }, [])

  const refreshMessageLists = useCallback(() => {
    setListReload(value => value + 1)
  }, [])

  const resetQueuePosition = useCallback((index = 0, messageId = '') => {
    ++listRequestRef.current
    if (index === 0) setCursorStack([null])
    setPageIndex(index)
    setMessages([])
    setNextCursor(null)
    setListLoading(true)
    const sameMessage = Boolean(messageId && selectedMessageRef.current === messageId)
    chooseMessage(messageId)
    setInspecting(Boolean(messageId))
    setDetail(previous => previous?.id === messageId ? previous : null)
    setDetailError('')
    if (sameMessage) setDetailReload(value => value + 1)
  }, [chooseMessage])

  const refreshAfterPurge = useCallback((id, clearedAt) => {
    if (scopeRef.current.workspaceId !== id) return
    const cutoff = Date.parse(clearedAt)
    const clearedReceipt = attempt => attempt.status === 'received' && Date.parse(attempt.receipt.receivedAt) <= cutoff
    const clearedKeys = new Set(receiptAttemptsRef.current.filter(clearedReceipt).map(attempt => attempt.key))
    resetQueuePosition()
    setOverview(null)
    setCalendarDay('')
    setReceiptAttempts(current => current.filter(attempt => !clearedReceipt(attempt)))
    setActiveReceiptId(current => clearedKeys.has(current) ? '' : current)
    setMessageDraft(current => clearedKeys.has(current.key) ? emptyMessageDraft() : current)
    refreshMessageLists()
  }, [resetQueuePosition, refreshMessageLists])

  const changeFilters = useCallback(patch => {
    setFilters(previous => ({ ...previous, ...patch }))
    resetQueuePosition()
  }, [resetQueuePosition])

  const clearFilters = () => {
    setSearchDraft('')
    changeFilters(emptyFilters)
  }

  useEffect(() => {
    const q = searchDraft.trim()
    if (q === filters.q) return undefined
    const timer = setTimeout(() => changeFilters({ q }), 220)
    return () => clearTimeout(timer)
  }, [searchDraft, filters.q, changeFilters])

  const applySearch = event => {
    event.preventDefault()
    if (searchDraft.trim() !== filters.q) changeFilters({ q: searchDraft.trim() })
  }

  const selectMessage = messageId => {
    if (messageId !== selectedMessageRef.current) chooseMessage(messageId)
    setInspecting(true)
    writeWorkbenchRoute(section, messageId)
    if (window.matchMedia('(max-width: 680px)').matches) window.scrollTo({ top: 0 })
  }

  const applySection = useCallback((nextSection, { state = '', messageId = '', groupConnectionId = '' } = {}) => {
    setSection(nextSection)
    setDeleteNotice(null)
    setGroupConnectionId(groupConnectionId)
    setSearchDraft('')
    setFilters({ ...emptyFilters, state })
    resetQueuePosition(0, messageId)
    window.scrollTo({ top: 0 })
  }, [resetQueuePosition])

  const selectSection = (nextSection, options) => {
    applySection(nextSection, options)
    writeWorkbenchRoute(nextSection, options?.groupConnectionId || options?.messageId)
  }

  useEffect(() => {
    if (authStatus !== 'signedIn') return undefined
    const restore = () => {
      const route = currentWorkbenchRoute()
      if (route.section !== section || route.messageId !== selectedMessageRef.current || route.groupConnectionId !== groupConnectionId) {
        applySection(route.section, route)
      }
    }
    window.addEventListener('popstate', restore)
    window.addEventListener('hashchange', restore)
    return () => {
      window.removeEventListener('popstate', restore)
      window.removeEventListener('hashchange', restore)
    }
  }, [authStatus, section, groupConnectionId, applySection])

  const closeInspector = useCallback(() => {
    if (section === 'board') chooseMessage('')
    else setInspecting(false)
    writeWorkbenchRoute(section)
    if (window.matchMedia('(max-width: 680px)').matches) window.scrollTo({ top: 0 })
  }, [section, chooseMessage])

  useEffect(() => {
    if (section !== 'board' || !selectedMessageId || !inspecting) return undefined
    const closeOnEscape = event => {
      if (event.key === 'Escape' && !document.querySelector('dialog[open], .sidebar.is-open')) closeInspector()
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [section, selectedMessageId, inspecting, closeInspector])

  useEffect(() => {
    if (inspecting && selectedMessageId && (section === 'board' || window.matchMedia('(max-width: 680px)').matches)) {
      document.querySelector('.inspector .inspect-back')?.focus({ preventScroll: true })
    }
  }, [inspecting, selectedMessageId, section])

  const saveWorkspace = async changes => {
    if (!workspace || scopeRef.current.workspaceId !== workspace.id) throw new Error('当前工作区不可用。')
    const { id } = workspace
    const { generation } = scopeRef.current
    const apply = data => {
      if (scopeRef.current.workspaceId === id && scopeRef.current.generation === generation) {
        setWorkspaces(previous => previous.map(entry => entry.id === id ? data : entry))
        if (data.timeZone !== workspace.timeZone) {
          setCalendarDay('')
          refreshMessageLists()
        }
      }
    }
    try {
      const { data } = await requestJson(workspacePath(id), {
        method: 'PATCH', body: { ...changes, expectedVersion: workspace.version }, csrfToken: session?.csrfToken,
      })
      apply(data)
      return data
    } catch (error) {
      if (error instanceof ApiProblem && error.code === 'VERSION_CONFLICT'
        && scopeRef.current.workspaceId === id && scopeRef.current.generation === generation) {
        try {
          const { data } = await requestJson(workspacePath(id))
          apply(data)
        } catch {
          // Keep the draft and surface the conflict for a later retry.
        }
      }
      throw error
    }
  }

  const nextPage = () => {
    if (!nextCursor || listLoading) return
    setCursorStack(current => [...current.slice(0, pageIndex + 1), nextCursor])
    resetQueuePosition(pageIndex + 1)
  }

  const previousPage = () => {
    if (pageIndex <= 0 || listLoading) return
    resetQueuePosition(pageIndex - 1)
  }

  const sendReceiptAttempt = useCallback(async attempt => {
    if (attempt.workspaceId !== scopeRef.current.workspaceId
        || attempt.generation !== scopeRef.current.generation) return
    setActiveReceiptId(attempt.key)
    setReceiptBusy(true)
    setReceiptError('')
    updateReceiptAttempt(attempt.key, { status: 'sending', problem: '', retryable: false })
    try {
      const { data } = await requestJson(workspacePath(attempt.workspaceId, '/messages'), {
        method: 'POST',
        body: attempt.body,
        csrfToken: session?.csrfToken,
        idempotencyKey: attempt.key,
      })
      if (attempt.workspaceId !== scopeRef.current.workspaceId
          || attempt.generation !== scopeRef.current.generation) return
      if (!isValidReceipt(data)) {
        const error = new Error('服务端响应不包含完整收件回执。')
        error.name = 'NetworkError'
        throw error
      }
      updateReceiptAttempt(attempt.key, { status: 'received', receipt: data, problem: '', retryable: false })
      setSection('inbox')
      setFilters(emptyFilters)
      setSearchDraft('')
      setCursorStack([null])
      setPageIndex(0)
      chooseMessage(data?.messageId || '')
      setInspecting(false)
      refreshMessageLists()
    } catch (error) {
      if (error?.name === 'AbortError') return
      if (attempt.workspaceId !== scopeRef.current.workspaceId
          || attempt.generation !== scopeRef.current.generation) return
      const knownNoWrite = errorHasKnownNoWrite(error)
      updateReceiptAttempt(attempt.key, {
        status: knownNoWrite && attempt.status !== 'unknown' ? 'not_received' : 'unknown',
        problem: problemMessage(error),
        retryable: error instanceof ApiProblem && (error.retryable || [429, 503].includes(error.status)),
        errorCode: error instanceof ApiProblem ? error.code : '',
      })
    } finally {
      if (attempt.workspaceId === scopeRef.current.workspaceId
          && attempt.generation === scopeRef.current.generation) setReceiptBusy(false)
    }
  }, [chooseMessage, refreshMessageLists, session?.csrfToken, updateReceiptAttempt])

  const submitMessage = async event => {
    event.preventDefault()
    setReceiptError('')
    if (!messageDraft.text.trim()) {
      setReceiptError('请先输入消息正文。')
      return
    }
    if (new TextEncoder().encode(messageDraft.text).length > 16_384) {
      setReceiptError('消息正文超过 16 KiB 限额，请缩短后再提交。')
      return
    }
    let occurredAt = null
    if (messageDraft.occurredAtLocal) {
      try {
        occurredAt = dateTimeLocalToIso(messageDraft.occurredAtLocal, timeZone)
      } catch (error) {
        setReceiptError(error.message)
        return
      }
    }
    const attempt = {
      key: messageDraft.key,
      workspaceId,
      generation: scopeRef.current.generation,
      body: { text: messageDraft.text, occurredAt },
      status: 'sending',
      createdAt: Date.now(),
    }
    setReceiptAttempts(current => [attempt, ...current].slice(0, 30))
    await sendReceiptAttempt(attempt)
  }

  const startNewMessage = useCallback(preserveText => {
    const currentText = preserveText ? activeReceipt?.body?.text ?? messageDraft.text : ''
    let currentTime = ''
    if (preserveText) currentTime = activeReceipt
      ? formatDateTimeLocal(activeReceipt.body.occurredAt, timeZone) : messageDraft.occurredAtLocal
    setMessageDraft({ ...emptyMessageDraft(), text: currentText, occurredAtLocal: currentTime })
    setActiveReceiptId('')
    setReceiptError('')
  }, [activeReceipt, messageDraft.occurredAtLocal, messageDraft.text, timeZone])

  const openReceiptMessage = messageId => {
    if (!messageId || !workspaceId) return
    setComposeOpen(false)
    selectSection('inbox', { messageId })
    refreshMessageLists()
  }

  const openReview = () => {
    if (!detail || detail.id !== selectedMessageId || !canReview) return
    if (reviewAttempt?.status !== 'unknown') {
      setReviewForm({ ...itemFormFromView(detail.item, timeZone), title: detail.item?.title || detail.title || '等待人工整理' })
      setReviewError('')
    }
    setReviewOpen(true)
  }

  useEffect(() => {
    if (!reviewNotice) return undefined
    const timer = setTimeout(() => setReviewNotice(''), 3200)
    return () => clearTimeout(timer)
  }, [reviewNotice])

  const buildItemInput = useCallback((form = reviewForm, currentItem = detail?.item) => {
    const title = itemText(form.title, '事项标题', 120)
    if (form.kind === 'todo') {
      const action = itemText(form.action, '待办行动', 500)
      const existingTodo = currentItem?.kind === 'todo' ? currentItem : null
      let dueAt
      if (!form.dueAtTouched && existingTodo) dueAt = existingTodo.dueAt ?? null
      else dueAt = form.dueAtLocal ? dateTimeLocalToIso(form.dueAtLocal, timeZone) : null
      const displayName = itemText(form.assigneeName, '负责人名称', 80, false)
      const assignee = !form.assigneeTouched && existingTodo
        ? existingTodo.assignee ?? null
        : displayName ? { displayName, userId: null } : null
      return {
        kind: 'todo',
        title,
        action,
        assignee,
        dueAt,
      }
    }
    if (form.kind === 'notification') {
      const summary = itemText(form.summary, '通知摘要', 500)
      return {
        kind: 'notification',
        title,
        summary,
        priority: form.priority || null,
      }
    }
    if (form.kind === 'schedule') {
      if (!form.startAtLocal) throw new Error('请填写日程开始时间。')
      const existingSchedule = currentItem?.kind === 'schedule' ? currentItem : null
      const startAt = !form.startAtTouched && existingSchedule
        ? existingSchedule.startAt
        : dateTimeLocalToIso(form.startAtLocal, timeZone)
      const endAt = !form.endAtTouched && existingSchedule
        ? existingSchedule.endAt ?? null
        : form.endAtLocal ? dateTimeLocalToIso(form.endAtLocal, timeZone) : null
      if (endAt && endAt < startAt) throw new Error('结束时间不能早于开始时间。')
      const summary = itemText(form.summary, '日程摘要', 500, false)
      return {
        kind: 'schedule',
        title,
        startAt,
        endAt,
        ...(summary ? { summary } : {}),
      }
    }
    throw new Error('请选择有效的事项类型。')
  }, [detail, reviewForm, timeZone])

  const sendReviewAttempt = useCallback(async attempt => {
    if (attempt.workspaceId !== scopeRef.current.workspaceId
        || attempt.generation !== scopeRef.current.generation
        || selectedMessageRef.current !== attempt.messageId) return
    setReviewBusy(true)
    setReviewError('')
    setReviewNotice('')
    setReviewAttempt({ ...attempt, status: 'sending' })
    try {
      const { data } = await requestJson(messagePath(attempt.workspaceId, attempt.messageId, '/reviews'), {
        method: 'POST',
        body: attempt.body,
        csrfToken: session?.csrfToken,
        idempotencyKey: attempt.key,
      })
      const sameWorkspace = attempt.workspaceId === scopeRef.current.workspaceId
        && attempt.generation === scopeRef.current.generation
      if (!sameWorkspace) return
      refreshMessageLists()
      if (!isCurrentMessage(attempt.messageId, attempt.workspaceId, attempt.generation)) return
      if (!data || typeof data.id !== 'string' || !Number.isInteger(data.version) || !['todo', 'notification', 'schedule'].includes(data.kind)) {
        setReviewAttempt({ ...attempt, status: 'unknown' })
        setReviewError('')
        return
      }
      setReviewAttempt(null)
      setReviewOpen(false)
      const notice = attempt.successMessage
        || (attempt.purpose === 'candidate'
          ? data.contentVersion > attempt.priorContentVersion
            ? '新整理结果已确认，旧版本的群内披露审批已失效。'
            : '新整理结果已确认。'
          : '人工复核已保存。')
      setReviewNotice(notice)
      setReviewError('')
      setDetail(previous => previous?.id === attempt.messageId ? {
        ...previous,
        candidate: null,
        item: data,
        itemId: data?.id || previous.itemId,
        processingState: 'settled',
        reviewReason: null,
      } : previous)
      try {
        const { data: latest } = await requestJson(messagePath(attempt.workspaceId, attempt.messageId))
        if (isCurrentMessage(attempt.messageId, attempt.workspaceId, attempt.generation)) {
          setDetail(previous => previous?.id === attempt.messageId
            ? { ...latest, item: latest?.item || data, itemId: latest?.itemId || data.id }
            : previous)
        }
      } catch {
        if (isCurrentMessage(attempt.messageId, attempt.workspaceId, attempt.generation)) {
          setDetailReload(value => value + 1)
        }
      }
    } catch (error) {
      if (error?.name === 'AbortError') return
      if (attempt.workspaceId !== scopeRef.current.workspaceId
          || attempt.generation !== scopeRef.current.generation
          || selectedMessageRef.current !== attempt.messageId) return
      const candidateStale = error instanceof ApiProblem && error.code === 'CANDIDATE_STALE'
      if (error instanceof ApiProblem && ['VERSION_CONFLICT', 'CANDIDATE_STALE'].includes(error.code)) {
        setDetailReload(value => value + 1)
      }
      if (errorHasKnownNoWrite(error) && attempt.status !== 'unknown') {
        setReviewAttempt(null)
        if (attempt.purpose === 'candidate' && !candidateStale) setActionError(problemMessage(error))
        else if (candidateStale) setActionError('')
        else setReviewError(problemMessage(error))
      } else {
        setReviewAttempt({ ...attempt, status: 'unknown' })
        setReviewError('')
        if (attempt.purpose === 'candidate') {
          setReviewForm({
            ...itemFormFromView(detail?.item, timeZone),
            title: detail?.item?.title || detail?.title || '等待人工整理',
          })
          setReviewOpen(true)
          setDetailReload(value => value + 1)
        }
      }
    } finally {
      if (isCurrentMessage(attempt.messageId, attempt.workspaceId, attempt.generation)) setReviewBusy(false)
    }
  }, [detail, isCurrentMessage, refreshMessageLists, session?.csrfToken, timeZone])

  const startReviewDecision = async (body, { purpose = 'manual', successMessage, priorContentVersion } = {}) => {
    if (!detail || !workspaceId) return
    setActionError('')
    await sendReviewAttempt({
      key: createRequestKey(),
      body,
      workspaceId,
      messageId: detail.id,
      generation: scopeRef.current.generation,
      status: 'sending',
      purpose,
      successMessage,
      priorContentVersion,
    })
  }

  const submitReview = async event => {
    event.preventDefault()
    if (!detail || !workspaceId) return
    let item
    try {
      item = buildItemInput()
    } catch (error) {
      setReviewError(error.message)
      return
    }
    const body = {
      expectedVersion: detail.version,
      decision: 'manual',
      item,
      ...(detail.item ? { expectedItemVersion: detail.item.version } : {}),
    }
    await startReviewDecision(body)
  }

  const confirmCandidate = async () => {
    if (!detail?.item || !detail.candidate?.id) return
    setReviewError('')
    const body = {
      expectedVersion: detail.version,
      expectedItemVersion: detail.item.version,
      decision: 'apply_candidate',
      candidateId: detail.candidate.id,
    }
    await startReviewDecision(body, {
      purpose: 'candidate',
      priorContentVersion: detail.item.contentVersion,
    })
  }

  const keepCurrentCandidate = async () => {
    if (!detail?.item || !detail.candidate?.id) return
    let item
    try {
      item = buildItemInput(itemFormFromView(detail.item, timeZone), detail.item)
    } catch (error) {
      setActionError(error.message)
      return
    }
    setActionError('')
    setReviewError('')
    const body = {
      expectedVersion: detail.version,
      expectedItemVersion: detail.item.version,
      decision: 'manual',
      item,
    }
    await startReviewDecision(body, {
      purpose: 'candidate',
      successMessage: '已保留当前事项并放弃新整理结果。',
    })
  }

  const retryReviewAttempt = () => {
    if (!reviewAttempt) return
    sendReviewAttempt(reviewAttempt)
  }

  const editAfterUnknownReview = () => {
    if (!window.confirm('这次确认结果未确认。继续编辑会放弃原请求键，请先确定不再重试原确认。')) return
    setReviewAttempt(null)
    setReviewError('你可以继续编辑并以新的确认请求提交。')
  }

  const setCompletion = useCallback(async (item, state) => {
    const scope = scopeRef.current
    if (!workspaceId || scope.workspaceId !== workspaceId) throw new Error('当前工作区不可用。')
    const currentScope = () => scopeRef.current.generation === scope.generation
      && scopeRef.current.workspaceId === workspaceId
    try {
      const { data } = await requestJson(itemPath(workspaceId, item.id, '/completion'), {
        method: 'PUT',
        body: { expectedVersion: item.version, state },
        csrfToken: session?.csrfToken,
      })
      if (currentScope()) {
        refreshMessageLists()
        if (selectedMessageRef.current === item.messageId) {
          setDetail(previous => previous?.id === item.messageId ? { ...previous, item: data } : previous)
        }
        return data
      }
      return null
    } catch (error) {
      if (currentScope() && error instanceof ApiProblem && error.code === 'VERSION_CONFLICT') {
        refreshMessageLists()
        if (selectedMessageRef.current === item.messageId) setDetailReload(value => value + 1)
      }
      throw error
    }
  }, [workspaceId, session?.csrfToken, refreshMessageLists])

  const performItemAction = async (action, item) => {
    const messageId = selectedMessageRef.current
    const requestWorkspaceId = workspaceId
    const generation = scopeRef.current.generation
    if (!item || !requestWorkspaceId || !messageId) return
    setActionBusy(true)
    setActionError('')
    try {
      if (action === 'completion') {
        const state = item.completionState === 'done' ? 'open' : 'done'
        await setCompletion(item, state)
      } else {
        const read = !item.readAt
        const { data } = await requestJson(itemPath(requestWorkspaceId, item.id, '/reading'), {
          method: 'PUT',
          body: { read },
          csrfToken: session?.csrfToken,
        })
        if (requestWorkspaceId === scopeRef.current.workspaceId && generation === scopeRef.current.generation) refreshMessageLists()
        if (!isCurrentMessage(messageId, requestWorkspaceId, generation)) return
        setDetail(previous => previous?.id === messageId
          ? { ...previous, item: { ...previous.item, readAt: data?.readAt ?? null } }
          : previous)
      }
    } catch (error) {
      if (isCurrentMessage(messageId, requestWorkspaceId, generation)) {
        setActionError(problemMessage(error))
      }
    } finally {
      if (isCurrentMessage(messageId, requestWorkspaceId, generation)) setActionBusy(false)
    }
  }

  const toggleVisibility = async () => {
    if (!detail || !workspaceId) return
    const messageId = detail.id
    const requestWorkspaceId = workspaceId
    const generation = scopeRef.current.generation
    setActionBusy(true)
    setActionError('')
    const visibility = detail.visibility === 'workspace' ? 'private' : 'workspace'
    try {
      const { data } = await requestJson(messagePath(requestWorkspaceId, messageId, '/visibility'), {
        method: 'PATCH',
        body: { expectedVersion: detail.version, visibility },
        csrfToken: session?.csrfToken,
      })
      if (requestWorkspaceId === scopeRef.current.workspaceId && generation === scopeRef.current.generation) refreshMessageLists()
      if (!isCurrentMessage(messageId, requestWorkspaceId, generation)) return
      setDetail(previous => previous?.id === messageId ? data : previous)
    } catch (error) {
      if (isCurrentMessage(messageId, requestWorkspaceId, generation)) {
        setActionError(problemMessage(error))
        if (error instanceof ApiProblem && error.code === 'VERSION_CONFLICT') setDetailReload(value => value + 1)
      }
    } finally {
      if (isCurrentMessage(messageId, requestWorkspaceId, generation)) setActionBusy(false)
    }
  }

  const retryExtraction = async () => {
    if (!detail || !workspaceId || !canReview) return
    const { id, version } = detail
    const { generation } = scopeRef.current
    const previous = extractionAttemptRef.current
    const key = previous?.id === id && previous.version === version && previous.generation === generation
      ? previous.key : createRequestKey()
    extractionAttemptRef.current = { id, version, generation, key }
    setActionBusy(true)
    setActionError('')
    try {
      await requestJson(messagePath(workspaceId, id, '/extraction-runs'), {
        method: 'POST', body: { expectedVersion: version }, csrfToken: session?.csrfToken, idempotencyKey: key,
      })
      if (isCurrentMessage(id, workspaceId, generation)) {
        setDetailReload(value => value + 1)
        refreshMessageLists()
      }
    } catch (error) {
      if (isCurrentMessage(id, workspaceId, generation)) {
        setActionError(problemMessage(error))
        if (error instanceof ApiProblem && error.code === 'VERSION_CONFLICT') setDetailReload(value => value + 1)
      }
    } finally {
      if (isCurrentMessage(id, workspaceId, generation)) setActionBusy(false)
    }
  }

  const openComposer = () => {
    if (activeReceipt?.status === 'received') startNewMessage(false)
    setReceiptError('')
    setComposeOpen(true)
  }

  async function deleteMessage(message, title) {
    const scope = scopeRef.current
    if (!workspaceId || scope.workspaceId !== workspaceId || selectedMessageRef.current !== message.id) {
      throw new Error('当前消息已切换，请重新打开后删除。')
    }
    try {
      await requestJson(messagePath(workspaceId, message.id), {
        method: 'DELETE',
        csrfToken: session?.csrfToken,
        body: { expectedVersion: message.version, expectedItemVersion: message.item?.version ?? null },
      })
    } catch (error) {
      if (scopeRef.current === scope && error instanceof ApiProblem && error.code === 'VERSION_CONFLICT') {
        refreshMessageLists()
        if (selectedMessageRef.current === message.id) setDetailReload(value => value + 1)
      }
      throw error
    }
    if (scopeRef.current !== scope) return
    const route = currentWorkbenchRoute()
    if (selectedMessageRef.current === message.id) {
      resetQueuePosition()
      if (route.messageId === message.id) writeWorkbenchRoute(route.section, '', true)
      requestAnimationFrame(() => document.getElementById('page-content')?.focus({ preventScroll: true }))
    }
    const clearedKeys = new Set(receiptAttemptsRef.current.filter(attempt => attempt.receipt?.messageId === message.id)
      .map(attempt => attempt.key))
    if (clearedKeys.size > 0) {
      setReceiptAttempts(current => current.filter(attempt => !clearedKeys.has(attempt.key)))
      setActiveReceiptId(current => clearedKeys.has(current) ? '' : current)
      setMessageDraft(current => clearedKeys.has(current.key) ? emptyMessageDraft() : current)
    }
    refreshMessageLists()
    if (route.section === section) setDeleteNotice({ workspaceId, section, title })
  }

  if (authStatus === 'checking' || authStatus === 'signingIn') {
    return <LoginPage busy error="" onSubmit={signIn} />
  }
  if (authStatus === 'unavailable') {
    return <LoginPage busy={false} error={authError} onRetry={() => setAuthReload(value => value + 1)} onSubmit={signIn} />
  }
  if (authStatus === 'signedOut') {
    return <LoginPage busy={false} error={authError} onSubmit={signIn} />
  }

  const currentDetail = detail?.id === selectedMessageId ? detail : null
  const inspector = workspace && <MessageInspector key={`${workspaceId}:${selectedMessageId}`} section={section}
    workspaceId={workspaceId} workspaceName={workspace.name} userId={session?.user?.id}
    selectedMessageId={selectedMessageId} detail={currentDetail} detailLoading={detailLoading} detailError={detailError}
    timeZone={timeZone} canReview={canReview} canProcess={canProcess}
    onBack={closeInspector} onToggleVisibility={toggleVisibility}
    onOpenReview={openReview} onRetryExtraction={retryExtraction} reviewNotice={reviewNotice}
    onConfirmCandidate={confirmCandidate} onKeepCurrent={keepCurrentCandidate}
    onToggleCompletion={() => performItemAction('completion', currentDetail?.item)}
    onToggleReading={() => performItemAction('reading', currentDetail?.item)}
    actionBusy={actionBusy || reviewBusy} actionError={actionError}
    onDelete={queueSections.has(section) ? deleteMessage : undefined} />
  const settings = { workspace, user: session?.user, onSaveWorkspace: saveWorkspace,
    onSelectSection: selectSection, describeError: problemMessage }
  let content
  if (section === 'appearance') {
    content = <AppearanceSettings key={session.user.id} userId={session.user.id}
      appearance={accountPreferences?.userId === session.user.id ? accountPreferences.appearance : null}
      onSave={saveAppearancePreference} />
  } else if (section === 'system') {
    content = <SystemSettingsPage system={system} systemError={systemError} csrfToken={session?.csrfToken}
      reloadSystem={reloadSystem} describeError={problemMessage} />
  } else if (!workspace) {
    content = <div className="panel"><QueueEmpty title="尚无可访问的工作区" text={system?.canCreateWorkspaces
      ? '可从顶栏工作区菜单新建工作区。' : '请联系工作区管理员授予成员权限。'}>
      <button className="button quiet" type="button" onClick={logout}>退出</button>
    </QueueEmpty></div>
  } else if (section === 'board') {
    content = <WorkbenchBoard key={workspaceId} workspace={workspace} user={session?.user}
      reloadKey={listReload} selectedMessageId={selectedMessageId} inspector={inspector} describeError={problemMessage}
      onSelectMessage={selectMessage} onCompose={openComposer} onSetCompletion={setCompletion} />
  } else if (section === 'calendar') {
    content = <CalendarPage workspace={workspace} selectedDay={calendarDay} onSelectDay={setCalendarDay}
      onOpenMessage={messageId => selectSection('inbox', { messageId })} reloadKey={listReload} describeError={problemMessage} />
  } else if (section === 'setup') {
    content = <LocalSetupPage key={workspaceId} {...settings} />
  } else if (section === 'channels') {
    content = <ChannelsPage key={workspaceId} workspace={workspace} user={session?.user} csrfToken={session?.csrfToken}
      groupConnectionId={groupConnectionId} onSelectGroupConnection={id => selectSection('channels', { groupConnectionId: id })}
      describeError={problemMessage} onGoInbox={() => selectSection('inbox')} />
  } else if (section === 'query') {
    content = <ConversationQueryPage key={workspaceId} workspace={workspace} describeError={problemMessage} />
  } else if (section === 'workspace') {
    content = <WorkspaceSettingsPage key={`${session?.user?.id}:${workspaceId}`} workspace={workspace}
      userId={session?.user?.id} csrfToken={session?.csrfToken}
      operationCache={dataOperationsRef.current} onSaveWorkspace={saveWorkspace}
      onPurgeSucceeded={refreshAfterPurge} describeError={problemMessage} />
  } else {
    content = <>
      <PageHeading section={section} timeZone={timeZone} />
      {section === 'inbox' && <>
        <InboxStats overview={overview} unavailable={Boolean(overviewError)}
          onInbox={() => selectSection('inbox')} onReview={() => selectSection('review')}
          onToday={() => selectSection('todos', { state: 'today' })} onUnread={() => selectSection('notices', { state: 'unread' })} />
        {overviewError && <div className="banner" data-tone="warning" role="status">
          <p>无法读取事项概况。{overviewError}</p>
          <button type="button" className="quiet-link" onClick={refreshMessageLists}>重新读取</button>
        </div>}
      </>}
      <div className={`split${inspecting && selectedMessageId ? ' is-inspecting' : ''}`}>
        <MessageQueue section={section} messages={messages} loading={listLoading} error={listError}
          selectedMessageId={selectedMessageId} timeZone={timeZone} filters={filters} query={searchDraft}
          onQueryChange={setSearchDraft} onSearch={applySearch} onFilterChange={changeFilters} onResetFilters={clearFilters}
          onSelectMessage={selectMessage} onCompose={openComposer} onReload={refreshMessageLists}
          pageIndex={pageIndex} hasNext={Boolean(nextCursor)} onPreviousPage={previousPage} onNextPage={nextPage} />
        {inspector}
      </div>
    </>
  }
  if (settingsSections.has(section)) {
    content = <GroupedSettings section={section} onSelectSection={selectSection} focusHeading={returningFromRecovery && section === "system"}>{content}</GroupedSettings>
  }

  return (
    <>
      <WorkbenchFrame user={session?.user} workspace={workspace} workspaces={workspaces} section={section}
        appearance={accountPreferences?.userId === session?.user?.id ? accountPreferences.appearance : null}
        overview={overview} onWorkspaceChange={switchWorkspace} onSelectSection={selectSection}
        canCreateWorkspaces={Boolean(system?.canCreateWorkspaces)} onCreateWorkspace={createWorkspace}
        describeError={problemMessage} onCompose={openComposer} onLogout={logout}>
        {authError && <p className="banner" data-tone="danger" role="alert">{authError}</p>}
        {deleteNotice?.workspaceId === workspaceId && deleteNotice.section === section && (
          <div className="toast" data-tone="success" role="status">
            <span>已删除「{deleteNotice.title}」</span>
            <button className="feedback-close" type="button" aria-label="关闭提示" onClick={() => setDeleteNotice(null)}>关闭</button>
          </div>
        )}
        {content}
      </WorkbenchFrame>
      <MessageComposer
        open={composeOpen}
        draft={messageDraft}
        setDraft={setMessageDraft}
        attempts={receiptAttempts}
        activeAttempt={activeReceipt}
        timeZone={timeZone}
        workspaceName={workspace?.name}
        busy={receiptBusy}
        error={receiptError}
        onClose={() => setComposeOpen(false)}
        onSubmit={submitMessage}
        onRetry={sendReceiptAttempt}
        onStartNew={startNewMessage}
        onOpenReceipt={openReceiptMessage}
      />
      <ReviewDialog open={reviewOpen} detail={currentDetail} form={reviewForm} setForm={setReviewForm}
        timeZone={timeZone} busy={reviewBusy} error={reviewError} onSubmit={submitReview}
        onCancel={() => setReviewOpen(false)} attempt={reviewAttempt} onRetryAttempt={retryReviewAttempt} onEditAttempt={editAfterUnknownReview} />
    </>
  )
}

function recoveryRoute() {
  return /^#recovery\/([0-9a-f-]{36})$/u.exec(window.location.hash)?.[1] || ''
}

function WorkbenchEntry() {
  const [route, setRoute] = useState(() => ({ recoveryId: recoveryRoute(), returning: false }))
  useEffect(() => {
    function update() {
      const recoveryId = recoveryRoute()
      setRoute(previous => ({ recoveryId, returning: Boolean(previous.recoveryId && !recoveryId) }))
    }
    window.addEventListener('hashchange', update)
    return () => window.removeEventListener('hashchange', update)
  }, [])
  return route.recoveryId ? <RecoveryWorkbench key={route.recoveryId} recoveryId={route.recoveryId} />
    : <App returningFromRecovery={route.returning} />
}

const root = document.getElementById('root')
createRoot(root).render(<><WorkbenchEntry /><WorkbenchMotion root={root} /></>)
