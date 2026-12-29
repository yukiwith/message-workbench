import React, { useEffect, useRef, useState } from 'react'
import { version } from '../package.json'
import { WorkspaceMenu } from './workspace-menu.jsx'
import { WorkbenchBackdrop } from './appearance/BackgroundArt.jsx'
import { WorkbenchSelect } from './workbench-select.jsx'

const pages = {
  board: { label: '事项看板', icon: 'board', description: '复核收到的消息，跟进待办进度。' },
  inbox: { label: '收件箱', icon: 'inbox', description: '查看网页和授权会话提交的消息、来源与整理结果。' },
  review: { label: '待复核', icon: 'review', description: '核对原文，补齐有疑问的字段，或重试整理。' },
  todos: { label: '待办', icon: 'check', description: '按截止时间跟进需要处理的动作。' },
  notices: { label: '通知', icon: 'bell', description: '查看需要知悉的变更，并标记阅读状态。' },
  calendar: { label: '日历', icon: 'calendar', description: '在工作区时区查看已确认的日程。' },
  setup: { label: '配置', icon: 'web' },
  workspace: { label: '设置', icon: 'gear' },
}

const navigation = [
  { label: '消息与事项', pages: ['board', 'inbox', 'review', 'todos', 'notices', 'calendar'] },
  { label: '配置与设置', pages: ['setup', 'workspace'] },
]
export const queueSections = new Set(['inbox', 'review', 'todos', 'notices'])
const recoveryNavigation = [{ label: '副本数据', pages: ['inbox', 'review', 'todos', 'notices', 'calendar'] }]
const configurationTabs = [['setup', '本地配置'], ['channels', '渠道连接'], ['query', '会话查询']]
const settingsTabs = [['workspace', '工作区设置'], ['appearance', '外观设置'], ['system', '系统设置']]
const configurationSections = new Set(configurationTabs.map(([section]) => section))
const instanceSettingsSections = new Set(settingsTabs.map(([section]) => section))
export const settingsSections = new Set([...configurationSections, ...instanceSettingsSections])
export const workbenchSections = new Set([...Object.keys(pages), ...settingsSections])
const sources = { web: '网页提交', wecom: '企业微信', wechat: '个人微信' }
const itemLabels = { todo: '待办', notification: '通知', schedule: '日程' }
const segments = {
  inbox: [['', '全部'], ['settled', '已整理'], ['review_required', '待复核']],
  todos: [['', '全部'], ['open', '待完成'], ['today', '今天待完成'], ['done', '已完成']],
  notices: [['', '全部'], ['unread', '未读'], ['read', '已读']],
}

export function Icon({ name }) {
  return <i className={`ico ico-${name}`} aria-hidden="true" />
}

export function GroupedSettings({ section, onSelectSection, focusHeading, children }) {
  const heading = useRef(null)
  useEffect(() => { if (focusHeading) heading.current?.focus() }, [focusHeading])
  const configuration = configurationSections.has(section)
  const title = configuration ? '配置' : '设置'
  const tabs = configuration ? configurationTabs : settingsTabs
  return (
    <>
      <header className="page-heading interface-heading" data-settings-section={section}>
        <h1 id="interface-page-title" ref={heading} tabIndex={focusHeading ? -1 : undefined}>{title}</h1>
        <nav className="interface-tabs" aria-label={title + "页签"}>
          {tabs.map(([id, label]) => <button key={id} type="button"
            aria-current={section === id ? 'page' : undefined} onClick={() => onSelectSection(id)}>{label}</button>)}
        </nav>
      </header>
      {children}
    </>
  )
}

export function WorkbenchFrame({ user, workspace, workspaces, section, overview, onWorkspaceChange,
  onSelectSection, canCreateWorkspaces, onCreateWorkspace, describeError, onCompose, onLogout,
  recoveryHeader, appearanceAccountId, children }) {
  const [menuOpen, setMenuOpen] = useState(false)
  const menuToggleRef = useRef(null)
  const username = user?.displayName || user?.username || ''
  const role = workspace?.role === 'admin' ? '管理员' : workspace ? '成员' : ''
  const identity = `${role} · ${username}`
  const showingSettings = instanceSettingsSections.has(section)

  useEffect(() => {
    if (!menuOpen) return undefined
    const onEscape = event => {
      if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return
      setMenuOpen(false)
      menuToggleRef.current?.focus({ preventScroll: true })
    }
    window.addEventListener('keydown', onEscape)
    return () => window.removeEventListener('keydown', onEscape)
  }, [menuOpen])

  return (
    <>
      <a className="skip-link" href="#page-content" onClick={event => {
        event.preventDefault()
        document.getElementById('page-content')?.focus()
      }}>跳到主要内容</a>
      <header className={`topbar${showingSettings ? ' settings-study-topbar' : ''}`}>
        <button type="button" className="button icon-only menu-toggle" ref={menuToggleRef} aria-label={menuOpen ? '关闭导航' : '打开导航'}
          aria-expanded={menuOpen} aria-controls="sidebar" onClick={() => setMenuOpen(value => !value)}>
          <Icon name="menu" />
        </button>
        <button type="button" className="brand" data-page="board" aria-label={recoveryHeader ? "消息工作台，打开副本收件箱" : "消息工作台，打开事项看板"} onClick={() => {
          setMenuOpen(false)
          onSelectSection(recoveryHeader ? 'inbox' : 'board')
        }}>
          <span className="brand-mark" aria-hidden="true"><i /></span>
          <span className="brand-name">消息工作台</span>
        </button>
        <WorkspaceMenu workspace={workspace} workspaces={workspaces} canCreate={canCreateWorkspaces}
          onSelect={id => { setMenuOpen(false); onWorkspaceChange(id) }}
          onCreate={onCreateWorkspace} describeError={describeError} />
        {!recoveryHeader && <div className="topbar-actions">
          <button type="button" className="button primary topbar-paste" onClick={onCompose} disabled={!workspace}>
            <Icon name="plus" />粘贴消息
          </button>
          {showingSettings ? <div className="study-identity" id="current-identity" role="group" aria-label="当前登录身份">
            <span className="study-avatar" aria-hidden="true">{[...username][0]}</span>
            <span className="study-identity-text"><strong>{username}</strong><span>{role}</span></span>
          </div> : <button type="button" className="button identity" id="identity" data-page="workspace" aria-label={`${identity}，打开工作区设置`}
            disabled={!workspace} onClick={() => {
              setMenuOpen(false)
              onSelectSection('workspace')
            }}>
            <span className="avatar" aria-hidden="true">{[...username][0]}</span>
            <span className="identity-label">{identity}</span>
          </button>}
          <button type="button" className="button quiet topbar-logout" data-testid="logout-button" onClick={onLogout}>退出</button>
        </div>}
      </header>
      {recoveryHeader}
      <div className={`app-shell workbench-floating-shell${recoveryHeader ? ' recovery-shell' : showingSettings ? ' settings-study' : ''}`}>
        <WorkbenchBackdrop userId={user?.id || appearanceAccountId} section={section} />
        <aside id="sidebar" className={`sidebar${menuOpen ? ' is-open' : ''}`}>
          <nav id="navigation" aria-label="工作台导航">
            {(recoveryHeader ? recoveryNavigation : navigation).map(group => (
              <div key={group.label} className="nav-group" role="group" aria-label={group.label}>
                <p className="nav-caption" aria-hidden="true">{group.label}</p>
                {group.pages.map(page => {
                  const info = pages[page]
                  const enabled = workspace || page === 'workspace'
                  const active = page === section
                    || (page === 'setup' && configurationSections.has(section))
                    || (page === 'workspace' && instanceSettingsSections.has(section))
                  const count = page === 'review' ? overview?.awaitingReview : page === 'notices' ? overview?.unreadNotifications : 0
                  return (
                    <button key={page} type="button" className="nav-item" data-page={page} aria-current={active ? 'page' : undefined}
                      disabled={!enabled} onClick={() => {
                        setMenuOpen(false)
                        onSelectSection(page)
                      }}>
                      <Icon name={info.icon} /><span>{info.label}</span>{count > 0 && <span className="nav-count">{count}</span>}
                    </button>
                  )
                })}
              </div>
            ))}
          </nav>
          {showingSettings && workspace && <div className="settings-mobile-actions">
            <button type="button" className="nav-item" onClick={() => { setMenuOpen(false); onCompose() }}>
              <Icon name="plus" /><span>粘贴消息</span>
            </button>
          </div>}
          <div className="sidebar-foot">
            <span className="local-status-dot" aria-hidden="true" />
            <span>{recoveryHeader ? "隔离副本" : <>本机工作台 <small>{version}</small></>}</span>
            {!recoveryHeader && <button type="button" className="button quiet compact mobile-logout" onClick={onLogout}>退出</button>}
          </div>
        </aside>
        <button type="button" className="mobile-scrim" aria-label="关闭导航" hidden={!menuOpen} onClick={() => setMenuOpen(false)} />
        <main id="page-content" className={`main-shell${showingSettings ? ' study-main' : ''}`} tabIndex={-1}
          aria-labelledby={settingsSections.has(section) ? 'interface-page-title' : undefined}>{children}</main>
      </div>
    </>
  )
}

export function PageHeading({ section, timeZone, children, asOf }) {
  const page = pages[section]
  return (
    <header className="page-heading">
      <div>
        {section === 'inbox' && <p className="heading-date">{new Intl.DateTimeFormat('zh-CN', {
          timeZone, month: 'long', day: 'numeric', weekday: 'long',
        }).format(asOf ? new Date(asOf) : new Date())}</p>}
        <h1>{page.label}</h1>
        <p>{page.description}</p>
      </div>
      {children && <div className="page-actions">{children}</div>}
    </header>
  )
}

export function InboxStats({ overview, unavailable, onInbox, onReview, onToday, onUnread }) {
  const cards = [
    { key: 'totalMessages', label: '全部消息', icon: 'inbox', tone: 'blue', onClick: onInbox },
    { key: 'awaitingReview', label: '待复核', icon: 'review', tone: 'amber', onClick: onReview },
    { key: 'todayTodos', label: '今日待办', icon: 'check', tone: 'green', onClick: onToday },
    { key: 'unreadNotifications', label: '未读通知', icon: 'bell', tone: 'blue', onClick: onUnread },
  ]
  return (
    <div className="stat-grid" aria-label="事项概况" aria-busy={!overview && !unavailable}>
      {cards.map(({ key, label, icon, tone, onClick }) => {
        const content = <><span><span className="stat-label">{label}</span><strong className="stat-value numbers">
          {overview?.[key] ?? '—'}
        </strong></span><span className="stat-icon"><Icon name={icon} /></span></>
        return onClick
          ? <button key={key} type="button" className="stat-card" data-tone={tone} onClick={onClick}>{content}</button>
          : <div key={key} className="stat-card stat-readonly" data-tone={tone}>{content}</div>
      })}
    </div>
  )
}

export function QueueEmpty({ title, text, icon = 'inbox', children }) {
  return (
    <div className="empty">
      <span className="empty-symbol"><Icon name={icon} /></span>
      <strong>{title}</strong><p>{text}</p>{children}
    </div>
  )
}

function rowStatus(message) {
  if (message.processingState === 'review_required') return ['待复核', 'amber']
  if (message.processingState === 'queued') return ['待整理', 'gray']
  if (message.processingState === 'extracting') return ['整理中', 'blue']
  if (message.itemKind === 'todo') return message.itemState === 'done' ? ['已完成', 'green'] : ['待处理', 'blue']
  if (message.itemKind === 'notification') return message.itemState === 'read' ? ['已读', 'gray'] : ['未读', 'blue']
  return ['已确认', 'green']
}

function MessageRow({ message, selected, formatTime, onSelectMessage }) {
  const [status, tone] = rowStatus(message)
  const kind = message.processingState === 'review_required' ? '' : itemLabels[message.itemKind]
  return (
    <li>
      <button type="button" className="message-row" data-testid="message-row" aria-pressed={selected}
        onClick={() => onSelectMessage(message.id)}>
        <span className="message-icon" data-channel={message.source}><Icon name={message.source === 'web' ? 'web' : 'chat'} /></span>
        <span className="row-copy">
          <strong className="row-title">{message.title || '等待人工整理'}</strong><span className="row-text">{message.snippet}</span>
          <span className="row-source">{sources[message.source] || '未知来源'}{kind ? ` · ${kind}` : ''}</span>
        </span>
        <span className="row-right"><span className="numbers">{formatTime(message.receivedAt)}</span><span className="chip" data-tone={tone}>{status}</span></span>
      </button>
    </li>
  )
}

export function MessageQueue({ section, messages, loading, error, selectedMessageId, timeZone, filters, query,
  onQueryChange, onSearch, onFilterChange, onResetFilters, onSelectMessage, onCompose, onReload,
  pageIndex, hasNext, onPreviousPage, onNextPage, readOnly }) {
  const isItemQueue = section === 'todos' || section === 'notices'
  const tryingFilter = query.trim() || filters.source || filters.state
  const localDay = new Intl.DateTimeFormat('zh-CN', { timeZone, dateStyle: 'short' })
  const today = localDay.format(new Date())
  const shorter = new Intl.DateTimeFormat('zh-CN', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const longer = new Intl.DateTimeFormat('zh-CN', { timeZone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const formatTime = value => {
    const time = new Date(value)
    return (localDay.format(time) === today ? shorter : longer).format(time)
  }
  return (
    <section className="queue" aria-label={`${pages[section].label}列表`} aria-busy={loading}>
      <div className="queue-toolbar">
        {segments[section] && <div className="filters" role="group" aria-label="按状态筛选">
          {segments[section].map(([value, label]) => (
            <button key={value} type="button" className="button filter-button" aria-pressed={value === filters.state}
              onClick={() => onFilterChange({ state: value })}>{label}</button>
          ))}
        </div>}
        <form className="queue-controls" onSubmit={onSearch}>
          <label className="search-field" htmlFor="record-search">
            <Icon name="search" /><span className="sr-only">搜索当前工作区消息</span>
            <input className="input" id="record-search" type="search" autoComplete="off" placeholder="搜索标题、原文、来源"
              value={query} onChange={event => onQueryChange([...event.target.value].slice(0, 100).join(''))} />
          </label>
          <label className="source-filter" htmlFor="source-filter">
            <span className="sr-only">按来源筛选</span>
            <WorkbenchSelect className="input" id="source-filter" value={filters.source}
              onChange={event => onFilterChange({ source: event.target.value })}>
              <option value="">全部来源</option>
              {Object.entries(sources).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </WorkbenchSelect>
          </label>
        </form>
      </div>
      {error ? (
        <QueueEmpty title="无法读取消息" text={error} icon="review">
          <button type="button" className="button secondary" onClick={onReload}>重新读取</button>
        </QueueEmpty>
      ) : loading && !messages.length ? <QueueEmpty title="正在读取消息" text="请稍候。" /> : messages.length ? (
        <ul className="queue-list">
          {messages.map(message => <MessageRow key={message.id} message={message} selected={message.id === selectedMessageId}
            formatTime={formatTime} onSelectMessage={onSelectMessage} />)}
        </ul>
      ) : tryingFilter ? (
        <QueueEmpty title="没有符合条件的消息" text="可以调整关键词、状态或来源。" icon="search">
          <button type="button" className="button secondary" onClick={onResetFilters}>清除筛选</button>
        </QueueEmpty>
      ) : section === 'inbox' ? (
        <QueueEmpty title="收件箱暂无消息" text={readOnly ? "备份时此工作区的收件箱为空。" : "粘贴授权文本，或连接渠道后从会话提交。"}>
          {!readOnly && <button type="button" className="button secondary" onClick={onCompose}>粘贴消息</button>}
        </QueueEmpty>
      ) : <QueueEmpty title={{ review: '没有需要复核的消息', todos: '暂无待办', notices: '暂无通知' }[section]}
        text="整理结果会显示在这里。" icon={pages[section].icon} />}
      <div className="list-summary small muted">
        <span role="status">{pageIndex > 0 || hasNext ? '本页 ' : ''}{messages.length} 条{isItemQueue ? '事项' : '消息'}</span>
        {(pageIndex > 0 || hasNext) && (
          <div className="inline" aria-label="消息翻页">
            <button type="button" className="button quiet compact" onClick={onPreviousPage} disabled={pageIndex === 0 || loading}>上一页</button>
            <button type="button" className="button quiet compact" onClick={onNextPage} disabled={!hasNext || loading}>下一页</button>
          </div>
        )}
      </div>
    </section>
  )
}
