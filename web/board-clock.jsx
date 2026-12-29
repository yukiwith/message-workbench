import React, { useEffect, useState } from 'react'
import './board-clock.css'

function useMinuteClock() {
  const [now, setNow] = useState(() => new Date())

  useEffect(() => {
    let minuteTimer
    const sync = () => {
      window.clearTimeout(minuteTimer)
      if (document.hidden) return
      const clock = Date.now()
      setNow(new Date(clock))
      minuteTimer = window.setTimeout(sync, 60_000 - (clock % 60_000))
    }
    document.addEventListener('visibilitychange', sync)
    sync()
    return () => {
      document.removeEventListener('visibilitychange', sync)
      window.clearTimeout(minuteTimer)
    }
  }, [])

  return now
}

export function BoardClock({ timeZone = 'Asia/Shanghai', children }) {
  const now = useMinuteClock()
  const dateLabel = new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    month: 'long',
    day: 'numeric',
    weekday: 'long',
  }).format(now)
  const timeLabel = new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(now)

  return (
    <time
      className="board-day board-clock-card numbers"
      data-testid="board-clock"
      dateTime={now.toISOString()}
      aria-label={`${dateLabel} ${timeLabel}`}
    >
      <span className="board-clock-icon" aria-hidden="true">{children}</span>
      <span className="board-clock-time">{timeLabel}</span>
      <span className="board-clock-date">{dateLabel}</span>
    </time>
  )
}
