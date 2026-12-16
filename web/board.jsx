import React, { useEffect, useMemo, useRef, useState } from 'react'
import { listAll, workspacePath } from './api.js'
import { Icon, QueueEmpty } from './workbench.jsx'

const stages = [
  { id: 'review', label: '待复核', icon: 'review', empty: '暂无待复核消息' },
  { id: 'open', label: '待处理', icon: 'clock', empty: '暂无待处理事项' },
  { id: 'done', label: '已完成', icon: 'check', empty: '暂无已完成事项' },
]

const sourceLabels = { web: '网页提交', wecom: '企业微信', wechat: '个人微信' }

function channelOf(entry) {
  return typeof entry?.source === 'string' ? entry.source : entry?.source?.channel
}

function sourceLabel(entry) {
  return sourceLabels[channelOf(entry)] || '未知来源'
}

function sourceIcon(entry) {
  return channelOf(entry) === 'web' ? 'web' : 'chat'
}

function entryKind(entry) {
  return entry.boardKind || (entry.kind === 'todo' ? 'todo' : 'review')
}

function entryStage(entry) {
  if (entryKind(entry) === 'review') return 'review'
  return entry.completionState === 'done' ? 'done' : 'open'
}

function messageIdOf(entry) {
  return entryKind(entry) === 'todo' ? entry.messageId : entry.id
}

function reviewPreview(entry) {
  let text = String(entry.snippet || entry.text || '').trim()
  text = text.replace(/^[\s。！？!?；;，,、]+/u, '')
  if (!text) return { title: '等待人工整理', context: '' }
  const boundary = /[\r\n。！？!?；;]+/u.exec(text)
  const firstEnd = boundary ? boundary.index : text.length
  const phrase = text.slice(0, firstEnd).trim()
  const trailing = boundary ? text.slice(firstEnd + boundary[0].length).trim() : ''
  if (!phrase) return { title: '等待人工整理', context: text }
  const characters = [...phrase]
  const title = characters.slice(0, 40).join('') + (characters.length > 40 ? '…' : '')
  const context = [characters.slice(40).join(''), trailing].filter(Boolean).join(' ').trim()
  return { title, context }
}

function titleOf(entry) {
  if (entryKind(entry) === 'review') return entry.title?.trim() || reviewPreview(entry).title
  return entry.title || entry.action || '未命名待办'
}

function snippetOf(entry) {
  if (entryKind(entry) === 'review' && !entry.title?.trim()) return reviewPreview(entry).context
  return entry.snippet || entry.text || entry.action || entry.summary || ''
}

function ownerOf(entry) {
  if (typeof entry.assignee === 'string') return entry.assignee
  return entry.assignee?.displayName || entry.ownerName || entry.owner || ''
}

function dateKey(value, timeZone) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date)
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]))
  return `${values.year}-${values.month}-${values.day}`
}

function formatBoardDate(value, timeZone, { review = false, dueToday = false } = {}) {
  if (!value) return review ? '入箱时间未知' : '未设截止时间'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return review ? '入箱时间未知' : '未设截止时间'
  if (dueToday) {
    return `今天 ${new Intl.DateTimeFormat('zh-CN', {
      timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(date)}`
  }
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date)
}

function isDueToday(entry, today, timeZone) {
  return entry.completionState !== 'done' && Boolean(entry.dueAt) && dateKey(entry.dueAt, timeZone) === today
}

function canMoveTodo(item, user, workspace) {
  const isOwner = Boolean(user?.id && item.ownerUserId === user.id)
  const permissions = Array.isArray(workspace?.permissions) ? workspace.permissions : []
  return isOwner || permissions.includes('items:process')
}

function entryTime(entry) {
  return entry.receivedAt || entry.source?.receivedAt || ''
}

function sortEntries(entries) {
  return entries.sort((left, right) => {
    if (entryKind(left) === 'todo' && entryKind(right) === 'todo') {
      const leftDue = left.dueAt ? Date.parse(left.dueAt) : Number.POSITIVE_INFINITY
      const rightDue = right.dueAt ? Date.parse(right.dueAt) : Number.POSITIVE_INFINITY
      if (leftDue !== rightDue) return leftDue - rightDue
    }
    return Date.parse(entryTime(right) || 0) - Date.parse(entryTime(left) || 0)
  })
}

function cardStatus(entry) {
  if (entryKind(entry) === 'review') return ['待复核', 'amber']
  return entry.completionState === 'done' ? ['已完成', 'green'] : ['待处理', 'blue']
}

function BoardSource({ entry }) {
  return (
    <span className="board-source" data-channel={channelOf(entry) || 'unknown'}>
      <Icon name={sourceIcon(entry)} />{sourceLabel(entry)}
    </span>
  )
}

function StatusChip({ entry }) {
  const [label, tone] = cardStatus(entry)
  return <span className="chip" data-tone={tone}>{label}</span>
}

export function WorkbenchBoard({ workspace, user, reloadKey, selectedMessageId, inspector,
  onSelectMessage, onCompose, onSetCompletion, describeError }) {
  const [reviewMessages, setReviewMessages] = useState([])
  const [todoItems, setTodoItems] = useState([])
  const [loading, setLoading] = useState(Boolean(workspace?.id))
  const [loadErrors, setLoadErrors] = useState([])
  const [mode, setMode] = useState('cards')
  const [lane, setLane] = useState('open')
  const [search, setSearch] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [source, setSource] = useState('all')
  const [todayOnly, setTodayOnly] = useState(false)
  const [retryCount, setRetryCount] = useState(0)
  const [dragged, setDragged] = useState(null)
  const [dropLane, setDropLane] = useState('')
  const [movingItemId, setMovingItemId] = useState('')
  const [actionError, setActionError] = useState('')
  const cardRefs = useRef(new Map())
  const previousSelectedMessageId = useRef('')
  const previousFilterResultKey = useRef(null)
  const timeZone = workspace?.timeZone || 'Asia/Shanghai'

  useEffect(() => {
    const nextQuery = search.trim()
    if (nextQuery === searchQuery) return undefined
    const timer = setTimeout(() => setSearchQuery(nextQuery), 220)
    return () => clearTimeout(timer)
  }, [search, searchQuery])

  useEffect(() => {
    if (!workspace?.id) {
      setReviewMessages([])
      setTodoItems([])
      setLoadErrors([])
      setLoading(false)
      return undefined
    }

    const controller = new AbortController()
    setReviewMessages([])
    setTodoItems([])
    setLoadErrors([])
    setLoading(true)
    setActionError('')

    const reviewPath = workspacePath(workspace.id, '/messages')
    const itemsPath = workspacePath(workspace.id, '/items')
    const query = {
      ...(searchQuery ? { q: searchQuery } : {}),
      ...(source !== 'all' ? { source } : {}),
    }
    Promise.allSettled([
      listAll(reviewPath, { query: { ...query, state: 'review_required' }, signal: controller.signal }),
      listAll(itemsPath, { query: { ...query, kind: 'todo' }, signal: controller.signal }),
    ]).then(([reviewsResult, todosResult]) => {
      if (controller.signal.aborted) return
      if (reviewsResult.status === 'fulfilled') setReviewMessages(reviewsResult.value)
      if (todosResult.status === 'fulfilled') setTodoItems(todosResult.value)
      const errors = []
      if (reviewsResult.status === 'rejected') errors.push({ label: '待复核消息', error: reviewsResult.reason })
      if (todosResult.status === 'rejected') errors.push({ label: '待办事项', error: todosResult.reason })
      setLoadErrors(errors)
      setLoading(false)
    })

    return () => controller.abort()
  }, [workspace?.id, user?.id, reloadKey, retryCount, searchQuery, source])

  useEffect(() => {
    if (selectedMessageId) {
      previousSelectedMessageId.current = selectedMessageId
      return
    }
    const previousId = previousSelectedMessageId.current
    if (previousId) {
      previousSelectedMessageId.current = ''
      cardRefs.current.get(previousId)?.focus({
        preventScroll: !window.matchMedia('(max-width: 680px)').matches,
      })
    }
  }, [selectedMessageId, mode, reviewMessages, todoItems])

  const allEntries = useMemo(() => [
    ...reviewMessages.map(message => ({ ...message, boardKind: 'review' })),
    ...todoItems.map(item => ({ ...item, boardKind: 'todo' })),
  ], [reviewMessages, todoItems])

  const today = dateKey(new Date(), timeZone)
  const filteredEntries = useMemo(() => {
    return sortEntries(allEntries.filter(entry => {
      if (entryKind(entry) === 'review' && todayOnly) return false
      if (todayOnly && !isDueToday(entry, today, timeZone)) return false
      return true
    }))
  }, [allEntries, todayOnly, today, timeZone])

  const groups = useMemo(() => stages.map(stage => ({
    ...stage,
    entries: filteredEntries.filter(entry => entryStage(entry) === stage.id),
  })), [filteredEntries])

  const filterResultKey = JSON.stringify([
    searchQuery,
    source,
    todayOnly,
    filteredEntries.map(entry => `${entryKind(entry)}:${entry.id}:${entryStage(entry)}`),
  ])
  useEffect(() => {
    if (mode !== 'cards' || previousFilterResultKey.current === filterResultKey) return
    previousFilterResultKey.current = filterResultKey
    if (filteredEntries.length === 0) return
    setLane(current => filteredEntries.some(entry => entryStage(entry) === current)
      ? current : entryStage(filteredEntries[0]))
  }, [mode, filterResultKey, filteredEntries])

  const filteredTodayCount = useMemo(() => allEntries.filter(entry => (
    entryKind(entry) === 'todo' && isDueToday(entry, today, timeZone)
  )).length, [allEntries, today, timeZone])

  const describe = error => {
    if (typeof describeError === 'function') {
      try {
        const message = describeError(error)
        if (message) return message
      } catch {
        // Fall back to the transport message when a custom formatter is unavailable.
      }
    }
    return error?.detail || error?.message || '请稍后重试。'
  }

  const focusRef = messageId => element => {
    if (element) cardRefs.current.set(messageId, element)
    else cardRefs.current.delete(messageId)
  }

  const selectEntry = entry => {
    const messageId = messageIdOf(entry)
    if (!messageId) return
    onSelectMessage?.(messageId)
  }

  const handleCompletion = async (item, targetState) => {
    if (!item || !canMoveTodo(item, user, workspace) || !onSetCompletion || movingItemId) return
    setActionError('')
    setMovingItemId(item.id)
    try {
      await onSetCompletion(item, targetState)
    } catch (error) {
      setActionError(describe(error))
    } finally {
      setMovingItemId('')
      setDragged(null)
      setDropLane('')
    }
  }

  const startDrag = (event, entry) => {
    if (entryKind(entry) !== 'todo' || !canMoveTodo(entry, user, workspace) || movingItemId) {
      event.preventDefault()
      return
    }
    const draggedEntry = { id: entry.id, stage: entryStage(entry) }
    setDragged(draggedEntry)
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', entry.id)
    }
  }

  const dragOverLane = (event, stageId) => {
    if (!dragged || stageId === 'review' || stageId === dragged.stage || movingItemId) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    setDropLane(stageId)
  }

  const dropOnLane = (event, stageId) => {
    event.preventDefault()
    if (!dragged || stageId === 'review' || stageId === dragged.stage) return
    const item = todoItems.find(candidate => candidate.id === dragged.id)
    void handleCompletion(item, stageId === 'done' ? 'done' : 'open')
  }

  const todayLabel = new Intl.DateTimeFormat('zh-CN', {
    timeZone, month: 'long', day: 'numeric', weekday: 'long',
  }).format(new Date())
  const hasFilters = Boolean(search.trim()) || Boolean(searchQuery) || todayOnly || source !== 'all'
  const searchPending = search.trim() !== searchQuery
  const nothingAvailableAfterError = !loading && loadErrors.length === 2 && allEntries.length === 0
  const selectedMessage = Boolean(selectedMessageId)

  const resetFilters = () => {
    setSearch('')
    setSearchQuery('')
    setSource('all')
    setTodayOnly(false)
    setLane('open')
  }

  let collection
  if (loading && allEntries.length === 0) {
    collection = <QueueEmpty title="正在读取事项" text="请稍候。" />
  } else if (nothingAvailableAfterError) {
    collection = (
      <QueueEmpty title="无法读取事项" text="请检查工作区连接后重试。" icon="review">
        <button type="button" className="button secondary" onClick={() => setRetryCount(value => value + 1)}>重新读取</button>
      </QueueEmpty>
    )
  } else if (filteredEntries.length === 0 && (hasFilters || mode === 'list')) {
    collection = hasFilters
      ? <QueueEmpty title="没有符合条件的事项" text="试试其他关键词，或清除筛选条件。" icon="search">
        <button type="button" className="button secondary" onClick={resetFilters}>清除筛选</button>
      </QueueEmpty>
      : <QueueEmpty title="暂无事项" text="粘贴消息后可在这里复核和跟进。" icon="board">
        <button type="button" className="button secondary" onClick={onCompose}>粘贴消息</button>
      </QueueEmpty>
  } else if (mode === 'list') {
    collection = (
      <div className="board-list">
        <table>
          <caption className="sr-only">事项列表，共 {filteredEntries.length} 条</caption>
          <thead><tr>
            <th scope="col">事项</th><th scope="col">状态</th>
            <th scope="col" className="list-source">消息来源</th>
            <th scope="col" className="list-owner">负责人</th>
            <th scope="col" className="list-date">截止时间</th>
          </tr></thead>
          <tbody>{filteredEntries.map(entry => {
            const messageId = messageIdOf(entry)
            const selected = messageId === selectedMessageId
            const dueToday = entryKind(entry) === 'todo' && isDueToday(entry, today, timeZone)
            return (
              <tr key={`${entryKind(entry)}:${entry.id}`} className={selected ? 'is-selected' : undefined}>
                <td><button ref={focusRef(messageId)} type="button" className="board-row-title" data-action="inspect" data-id={messageId}
                  data-testid="board-row" aria-pressed={selected} onClick={() => selectEntry(entry)}>{titleOf(entry)}</button></td>
                <td><StatusChip entry={entry} /></td>
                <td className="list-source"><BoardSource entry={entry} /></td>
                <td className="list-owner">{entryKind(entry) === 'todo' ? ownerOf(entry) || '—' : '—'}</td>
                <td className="list-date numbers">{entryKind(entry) === 'todo'
                  ? formatBoardDate(entry.dueAt, timeZone, { dueToday }) : '—'}</td>
              </tr>
            )
          })}</tbody>
        </table>
      </div>
    )
  } else {
    collection = (
      <>
        <div className="lane-switch" role="group" aria-label="选择看板列">
          {groups.map(({ id, label, entries }) => (
            <button key={id} type="button" className="button lane-button" data-action="board-lane" data-value={id}
              aria-pressed={lane === id} onClick={() => setLane(id)}>
              {label}<span className="numbers">{entries.length}</span>
            </button>
          ))}
        </div>
        <div className="board-columns" data-lane={lane} data-drag-stage={dragged?.stage}
          onDragEnd={() => { setDragged(null); setDropLane('') }}>
          {groups.map(({ id, label, icon, empty, entries }) => (
            <section key={id} className="board-lane" data-stage={id}
              data-drop-stage={id === 'review' ? undefined : id}
              data-drop-active={dropLane === id ? '' : undefined}
              aria-labelledby={`lane-${id}`}
              onDragOver={event => dragOverLane(event, id)}
              onDragEnter={event => dragOverLane(event, id)}
              onDragLeave={event => {
                if (!event.currentTarget.contains(event.relatedTarget)) setDropLane('')
              }}
              onDrop={event => dropOnLane(event, id)}>
              <header className="lane-heading">
                <span className="lane-status"><Icon name={icon} /></span>
                <h2 id={`lane-${id}`}>{label}</h2>
                <span className="lane-count numbers">{entries.length}</span>
              </header>
              {entries.length ? (
                <ul className="board-cards">{entries.map(entry => {
                  const messageId = messageIdOf(entry)
                  const selected = messageId === selectedMessageId
                  const dueToday = entryKind(entry) === 'todo' && isDueToday(entry, today, timeZone)
                  const dueAt = entryKind(entry) === 'review' ? entryTime(entry) : entry.dueAt
                  const owner = entryKind(entry) === 'todo' ? ownerOf(entry) : ''
                  const draggable = entryKind(entry) === 'todo' && canMoveTodo(entry, user, workspace) && movingItemId !== entry.id
                  return (
                    <li key={`${entryKind(entry)}:${entry.id}`}>
                      <button ref={focusRef(messageId)} type="button" className="board-card"
                        data-testid="board-card" data-action="inspect" data-id={messageId} aria-pressed={selected}
                        draggable={draggable} onDragStart={event => startDrag(event, entry)}
                        onClick={() => selectEntry(entry)}>
                        <span className="board-card-meta"><BoardSource entry={entry} />
                          {draggable && <Icon name="grip" />}</span>
                        <span className="board-card-copy"><strong>{titleOf(entry)}</strong><span>{snippetOf(entry)}</span></span>
                        <span className="board-card-foot">
                          <span className="board-date numbers" data-today={dueToday ? '' : undefined}>
                            <Icon name={entryKind(entry) === 'review' ? 'inbox' : 'calendar'} />
                            {formatBoardDate(dueAt, timeZone, { review: entryKind(entry) === 'review', dueToday })}
                            {entryKind(entry) === 'review' ? ' 入箱' : ''}
                          </span>
                          {owner && <span className="board-owner" title={`负责人：${owner}`}>
                            <span className="board-owner-mark" aria-hidden="true">{[...owner][0]}</span><span>{owner}</span>
                          </span>}
                        </span>
                      </button>
                    </li>
                  )
                })}</ul>
              ) : <p className="lane-empty">{empty}</p>}
              {id === 'review' && !todayOnly && <button type="button" className="button lane-add" data-action="paste" onClick={onCompose}>
                <Icon name="plus" />粘贴消息
              </button>}
            </section>
          ))}
        </div>
      </>
    )
  }

  return (
    <div className={`board-view${selectedMessage ? ' is-inspecting' : ''}`} data-testid="board-view">
      <div className="board-content">
        <header className="page-heading">
          <div><h1>事项看板</h1><p>复核收到的消息，跟进待办进度。</p></div>
          <time className="board-day numbers" dateTime={today}><Icon name="calendar" />{todayLabel}</time>
        </header>
        <div className="board-toolbar">
          <div className="board-view-controls">
            <div className="board-modes" role="group" aria-label="事项视图">
              <button type="button" className="button" data-action="board-mode" data-value="cards" aria-pressed={mode === 'cards'}
                onClick={() => setMode('cards')}><Icon name="board" />看板</button>
              <button type="button" className="button" data-action="board-mode" data-value="list" aria-pressed={mode === 'list'}
                onClick={() => setMode('list')}><Icon name="list" />列表</button>
            </div>
            <button type="button" className="button board-today" data-action="board-today" aria-pressed={todayOnly}
              onClick={() => { setTodayOnly(value => !value); setLane('open') }}>
              <Icon name="clock" />今日待办<span className="numbers">{todayOnly ? filteredEntries.length : filteredTodayCount}</span>
            </button>
          </div>
          <form className="queue-controls" onSubmit={event => { event.preventDefault(); setSearchQuery(search.trim()) }}>
            <label className="search-field" htmlFor="record-search">
              <Icon name="search" /><span className="sr-only">搜索事项</span>
              <input className="input" id="record-search" type="search" autoComplete="off"
                placeholder="搜索事项或原文" value={search}
                onChange={event => setSearch([...event.target.value].slice(0, 100).join(''))} />
            </label>
            <label className="source-filter" htmlFor="source-filter">
              <span className="sr-only">按来源筛选</span>
              <select className="input" id="source-filter" value={source} onChange={event => setSource(event.target.value)}>
                <option value="all">全部来源</option>
                {Object.entries(sourceLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
          </form>
        </div>
        {loadErrors.map(({ label, error }) => (
          <div key={label} className="banner" data-tone="warning" role="status">
            {label}暂时无法读取。{describe(error)}
            <button type="button" className="quiet-link" onClick={() => setRetryCount(value => value + 1)}>重新读取</button>
          </div>
        ))}
        {actionError && <div className="banner" data-tone="danger" role="alert">{actionError}</div>}
        <div className="board-collection" aria-busy={loading || searchPending}>{collection}</div>
      </div>
      {selectedMessage && (
        <aside className="board-drawer" aria-label="事项侧栏">
          {inspector || <QueueEmpty title="正在读取消息详情" text="请稍候。" />}
        </aside>
      )}
    </div>
  )
}
