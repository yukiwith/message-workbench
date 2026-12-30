import React, { useEffect, useRef, useState } from 'react'
import { listAll, requestJson } from './api.js'
import { CalendarPage } from './calendar.jsx'
import { MessageInspector } from './inspector.jsx'
import { InboxStats, MessageQueue, PageHeading, QueueEmpty, WorkbenchFrame } from './workbench.jsx'
import './recovery-view.css'

const emptyFilters = { q: '', source: '', state: '' }
const formatSnapshotTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' })
const displayError = error => error?.status === 401
  ? '登录会话已失效。请返回正式工作台登录，再打开副本。'
  : error?.status === 404
    ? '这个隔离副本的查看入口已失效。请返回系统设置重新打开。'
    : error?.detail || '暂时无法读取隔离副本，请重试。'

function preferredWorkspace(workspaces, preferences) {
  return workspaces.find(workspace => workspace.id === preferences?.workspaceId)?.id || workspaces[0]?.id || ''
}

function useRead(url, retry = 0) {
  const [response, setResponse] = useState(null)
  useEffect(() => {
    if (!url) return undefined
    const controller = new AbortController()
    requestJson(url, { signal: controller.signal }).then(({ data }) => {
      if (!controller.signal.aborted) setResponse({ url, retry, data })
    }).catch(error => {
      if (!controller.signal.aborted) setResponse({ url, retry, error: displayError(error) })
    })
    return () => controller.abort()
  }, [url, retry])
  return response?.url === url && response.retry === retry ? response : null
}

function fromItem(item) {
  return {
    id: item.messageId, title: item.title, snippet: item.snippet, source: item.source,
    receivedAt: item.receivedAt, processingState: 'settled', itemKind: item.kind,
    itemState: item.kind === 'todo' ? item.completionState : item.readAt ? 'read' : 'unread',
  }
}

export function RecoveryWorkbench({ recoveryId }) {
  const base = '/api/v1/system/recovery-views/' + encodeURIComponent(recoveryId)
  const [retry, setRetry] = useState(0)
  const [catalog, setCatalog] = useState(null)
  const [workspaceId, setWorkspaceId] = useState('')
  const [section, setSection] = useState('inbox')
  const [draft, setDraft] = useState('')
  const [filters, setFilters] = useState(emptyFilters)
  const [cursors, setCursors] = useState([''])
  const [selectedId, setSelectedId] = useState('')
  const [calendarDay, setCalendarDay] = useState('')
  const modeHeading = useRef(null)

  useEffect(() => {
    modeHeading.current?.focus({ preventScroll: true })
    window.scrollTo(0, 0)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const options = { signal: controller.signal }
    Promise.all([
      requestJson(base, options),
      listAll(base + '/workspaces', options),
      requestJson('/api/v1/account/preferences', options),
    ]).then(([{ data }, workspaces, { data: preferences }]) => {
      if (controller.signal.aborted) return
      setCatalog({ data, workspaces, preferences, retry })
      setWorkspaceId(current => workspaces.some(workspace => workspace.id === current)
        ? current
        : preferredWorkspace(workspaces, preferences))
    }).catch(error => {
      if (!controller.signal.aborted) setCatalog({ error: displayError(error), retry })
    })
    return () => controller.abort()
  }, [base, retry])

  const current = catalog?.retry === retry ? catalog : null
  const workspaces = current?.workspaces || []
  const workspace = workspaces.find(candidate => candidate.id === workspaceId)
  const timeZone = workspace?.timeZone || 'Asia/Shanghai'
  const workspaceUrl = workspace ? base + '/workspaces/' + encodeURIComponent(workspaceId) : ''
  const kind = { todos: 'todo', notices: 'notification' }[section]
  const query = new URLSearchParams({ limit: '20' })
  if (filters.q) query.set('q', filters.q)
  if (filters.source) query.set('source', filters.source)
  if (kind) query.set('kind', kind)
  if (section === 'review' || filters.state) query.set('state', section === 'review' ? 'review_required' : filters.state)
  if (cursors.at(-1)) query.set('cursor', cursors.at(-1))
  const queueUrl = workspaceUrl && section !== 'calendar'
    ? workspaceUrl + (kind ? '/items?' : '/messages?') + query : ''
  const list = useRead(queueUrl, retry)
  const overview = useRead(workspaceUrl ? workspaceUrl + '/inbox-overview' : '', retry)
  const detail = useRead(workspaceUrl && selectedId ? workspaceUrl + '/messages/' + encodeURIComponent(selectedId) : '', retry)

  function selectSection(next, messageId = '', nextFilters = emptyFilters) {
    setSection(next)
    setDraft('')
    setFilters(nextFilters)
    setCursors([''])
    setSelectedId(messageId)
  }

  function selectWorkspace(id) {
    setWorkspaceId(id)
    setCalendarDay('')
    selectSection('inbox')
  }

  function changeFilters(change) {
    setFilters(current => ({ ...current, ...change }))
    setCursors([''])
    setSelectedId('')
  }

  const mode = <div className="recovery-context">
    <div className="recovery-context-label">
      <strong ref={modeHeading} tabIndex={-1}><span>隔离副本</span><span className="recovery-readonly">只读</span></strong>
      {current?.data && <span className="recovery-snapshot-name" title={current.data.name}>
        {current.data.name}<span className="recovery-snapshot-date"> · {formatSnapshotTime.format(new Date(current.data.createdAt))}</span>
      </span>}
    </div>
    <a className="button secondary recovery-return" href="#settings/system">
      返回正式工作台
    </a>
  </div>

  let content
  if (!current) {
    content = <div className="panel" role="status">正在打开隔离副本…</div>
  } else if (current.error) {
    content = <div className="panel"><QueueEmpty title="无法打开隔离副本" text={current.error} icon="review">
      <button type="button" className="button secondary" onClick={() => setRetry(value => value + 1)}>重新读取</button>
    </QueueEmpty></div>
  } else if (!workspace) {
    content = <div className="panel"><QueueEmpty title="副本中暂无可查看的工作区" text="此副本保留备份时的工作区和成员权限。" /></div>
  } else if (section === 'calendar') {
    content = <CalendarPage key={workspaceId} workspace={workspace} selectedDay={calendarDay}
      onSelectDay={setCalendarDay} onOpenMessage={id => selectSection('inbox', id)}
      apiPrefix={base} asOf={current.data.createdAt} describeError={displayError} />
  } else {
    const rows = list?.data?.items || []
    content = <>
      <PageHeading section={section} timeZone={timeZone} asOf={current.data.createdAt} />
      {section === 'inbox' && <InboxStats overview={overview?.data} unavailable={Boolean(overview?.error)}
        onInbox={() => selectSection('inbox')} onReview={() => selectSection('review')}
        onToday={() => selectSection('todos', '', { ...emptyFilters, state: 'today' })}
        onUnread={() => selectSection('notices', '', { ...emptyFilters, state: 'unread' })} />}
      <div className={'split' + (selectedId ? ' is-inspecting' : '')}>
        <MessageQueue section={section} messages={kind ? rows.map(fromItem) : rows}
          loading={!list} error={list?.error} selectedMessageId={selectedId}
          timeZone={timeZone} filters={filters} query={draft}
          onQueryChange={setDraft} onSearch={event => { event.preventDefault(); changeFilters({ q: draft.trim() }) }}
          onFilterChange={changeFilters} onResetFilters={() => selectSection(section)}
          onSelectMessage={setSelectedId} onReload={() => setRetry(value => value + 1)}
          pageIndex={cursors.length - 1} hasNext={Boolean(list?.data?.nextCursor)}
          onPreviousPage={() => { setCursors(previous => previous.slice(0, -1)); setSelectedId('') }}
          onNextPage={() => { setCursors(previous => [...previous, list.data.nextCursor]); setSelectedId('') }}
          readOnly />
        <MessageInspector readOnly apiPrefix={base} section={section} selectedMessageId={selectedId}
          key={workspaceId + ':' + selectedId} detail={detail?.data}
          detailLoading={Boolean(selectedId && !detail)} detailError={detail?.error}
          userId={current.data.user.id} workspaceId={workspaceId} workspaceName={workspace.name}
          timeZone={timeZone} onBack={() => setSelectedId('')} />
      </div>
    </>
  }

  return <WorkbenchFrame appearance={current?.preferences?.appearance}
    workspace={workspace} workspaces={workspaces} section={section} overview={overview?.data}
    onWorkspaceChange={selectWorkspace} onSelectSection={selectSection} recoveryHeader={mode}>
    {content}
    {current?.data && <details className="recovery-location">
      <summary>副本存放位置</summary>
      <p>{current.data.directory}</p>
    </details>}
  </WorkbenchFrame>
}
