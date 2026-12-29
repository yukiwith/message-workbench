import React, { useEffect, useState } from 'react'
import { listAll, workspacePath } from './api.js'
import { formatDateTimeLocal } from './time.js'
import { Icon, PageHeading, QueueEmpty } from './workbench.jsx'

const weekdayLabels = ['一', '二', '三', '四', '五', '六', '日']
const dayTitle = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'UTC', month: 'long', day: 'numeric', weekday: 'long',
})

function utcDay(day) {
  return new Date(`${day}T00:00:00Z`)
}

function addDays(day, offset) {
  const date = utcDay(day)
  date.setUTCDate(date.getUTCDate() + offset)
  return date.toISOString().slice(0, 10)
}

function monthCells(month) {
  const first = utcDay(`${month}-01`)
  const offset = (first.getUTCDay() + 6) % 7
  const last = new Date(first)
  last.setUTCMonth(last.getUTCMonth() + 1, 0)
  const count = Math.ceil((offset + last.getUTCDate()) / 7) * 7
  return Array.from({ length: count }, (_, index) => addDays(`${month}-01`, index - offset))
}

export function CalendarPage({ workspace, selectedDay, onSelectDay, onOpenMessage, reloadKey, describeError, apiPrefix, asOf }) {
  const { id, timeZone } = workspace
  const today = formatDateTimeLocal(asOf ? new Date(asOf) : new Date(), timeZone).slice(0, 10)
  const day = selectedDay || today
  const month = day.slice(0, 7)
  const cells = monthCells(month)
  // Include all possible offsets for the displayed civil days and then group by the workspace zone.
  const from = utcDay(addDays(cells[0], -1)).toISOString()
  const to = utcDay(addDays(cells.at(-1), 2)).toISOString()
  const scope = JSON.stringify([id, timeZone, from, to, reloadKey])
  const [list, setList] = useState(null)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    listAll(apiPrefix ? workspacePath(id, '/items').replace('/api/v1', apiPrefix) : workspacePath(id, '/items'), {
      query: { kind: 'schedule', from, to },
      signal: controller.signal,
    }).then(items => {
      if (!controller.signal.aborted) {
        const events = items.map(item => {
          const start = formatDateTimeLocal(item.startAt, timeZone).slice(0, 10)
          const finish = item.endAt && Date.parse(item.endAt) > Date.parse(item.startAt)
            ? formatDateTimeLocal(new Date(Date.parse(item.endAt) - 1), timeZone).slice(0, 10) : start
          return { item, start, finish }
        })
        setList({ scope, retry, events, error: '' })
      }
    }).catch(error => {
      if (!controller.signal.aborted) setList({ scope, retry, events: [], error: describeError(error) })
    })
    return () => controller.abort()
  }, [id, from, to, timeZone, scope, retry, describeError, apiPrefix])

  const current = list?.scope === scope && list.retry === retry ? list : null
  const entriesFor = date => (current?.events ?? []).filter(({ start, finish }) => date >= start && date <= finish)
  const entries = entriesFor(day)
  const format = new Intl.DateTimeFormat('zh-CN', {
    timeZone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
  const moveMonth = offset => {
    const date = utcDay(`${month}-01`)
    date.setUTCMonth(date.getUTCMonth() + offset)
    onSelectDay(date.toISOString().slice(0, 10))
  }
  const [year, monthNumber] = month.split('-')

  return <>
    <PageHeading section="calendar" timeZone={timeZone}><span className="small muted">{timeZone}</span></PageHeading>
    <div className="calendar-layout" aria-busy={!current}>
      <section className="panel calendar-panel" aria-label="月历">
        <div className="month-heading">
          <h2>{year} 年 {Number(monthNumber)} 月</h2>
          <div className="inline month-toolbar">
            <button type="button" className="button icon-only" aria-label="上个月" onClick={() => moveMonth(-1)}><Icon name="left" /></button>
            <button type="button" className="button secondary compact" onClick={() => onSelectDay(today)}>{asOf ? "备份日期" : "今天"}</button>
            <button type="button" className="button icon-only" aria-label="下个月" onClick={() => moveMonth(1)}><Icon name="right" /></button>
          </div>
        </div>
        <div className="week-days" aria-hidden="true">{weekdayLabels.map(label => <span key={label}>周{label}</span>)}</div>
        <div className="calendar-grid" aria-label="选择日期">{cells.map(date => {
          const items = entriesFor(date)
          return <button key={date} type="button" className={`day${date.startsWith(month) ? '' : ' outside'}`}
            aria-label={dayTitle.format(utcDay(date)) + (items.length ? `，${items.length} 项日程` : '')}
            aria-current={date === today ? 'date' : undefined} aria-pressed={date === day} onClick={() => onSelectDay(date)}>
            <span className="day-number numbers">{Number(date.slice(-2))}</span>
            {items.slice(0, 2).map(({ item }) => <span className="event-line" key={item.id} aria-hidden="true">{item.title}</span>)}
            {items.length > 2 && <span className="day-more" aria-hidden="true">+{items.length - 2} 项</span>}
          </button>
        })}</div>
      </section>
      <section className="panel day-list" aria-label="所选日期的日程">
        <header className="section-head"><h2>{dayTitle.format(utcDay(day))}</h2>
          {current && !current.error && <span className="small muted" role="status">{entries.length} 项日程</span>}
        </header>
        {!current ? <p className="small muted" role="status">正在读取日程…</p> : current.error ? (
          <QueueEmpty title="无法读取日程" text={current.error} icon="calendar">
            <button type="button" className="button secondary" onClick={() => setRetry(value => value + 1)}>重新读取</button>
          </QueueEmpty>
        ) : entries.length ? entries.map(({ item }) => (
          <article className="event-card" key={item.id}><h3>{item.title}</h3>
            <p className="small muted">{format.format(new Date(item.startAt))}{item.endAt && ` 至 ${format.format(new Date(item.endAt))}`}</p>
            <button type="button" className="quiet-link" onClick={() => onOpenMessage(item.messageId)}>查看日程原文</button>
          </article>
        )) : <QueueEmpty title="当天暂无日程" text="确认的预约会出现在日历中。" icon="calendar" />}
      </section>
    </div>
  </>
}
