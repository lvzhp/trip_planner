import { useMemo } from 'react'
import type { Day } from '../types'
import { useTripStore } from '../stores/tripStore'
import { useUiStore } from '../stores/uiStore'
import { fmtDate, relativeTime } from '../lib/format'
import { Icon } from '../lib/icons'

const STATUS: Record<string, { label: string; cls: string }> = {
  confirmed: { label: '已确认', cls: 'confirmed' },
  proposed: { label: '待确认', cls: 'proposed' },
  draft: { label: '待细化', cls: 'draft' },
}

/**
 * 行程书记忆左侧目录（桌面 plan 模式）。
 * 只负责「去哪一天 / 打开哪个抽屉」，不再承载第二套行程渲染。
 */
export function DirectoryRail() {
  const trip = useTripStore(s => s.trip)
  const derived = useTripStore(s => s.derived)
  const activeDay = useUiStore(s => s.activeDay)
  const setActiveDay = useUiStore(s => s.setActiveDay)
  const openDrawer = useUiStore(s => s.openDrawer)
  const openItinerary = useUiStore(s => s.openItinerary)
  const openImport = useUiStore(s => s.openImport)
  const openThreads = useUiStore(s => s.openThreads)

  const summary = useMemo(() => {
    if (!trip) return null
    const confirmed = trip.days.filter(d => (d.status || 'confirmed') === 'confirmed').length
    const stops = trip.days.reduce((n, d) => n + d.stops.length, 0)
    const c = trip.constraints
    const dates = c.dateRange?.start
      ? `${fmtDate(c.dateRange.start)}–${fmtDate(c.dateRange.end)}`
      : '日期待定'
    const meta = [c.origin, `${trip.days.length}天${Math.max(0, trip.days.length - 1)}晚`, dates, c.travelers ? `${c.travelers}人` : '']
      .filter(Boolean)
      .join(' · ')
    return {
      confirmed,
      total: trip.days.length,
      stops,
      meta,
      conflicts: derived?.conflicts.length || 0,
      bookings: derived?.bookingTimeline.length || 0,
    }
  }, [trip, derived])

  if (!trip || !summary) return null

  return (
    <aside className="dir-rail" aria-label="行程目录">
      <div className="dir-head">
        <span className="dir-head-icon"><Icon name="panelRight" /></span>
        <span className="dir-head-title">行程目录</span>
      </div>

      <div className="dir-scroll">
        <div className="dir-overview">
          <div className="dir-overline">行程概览</div>
          <div className="dir-title">{trip.title || '未命名行程'}</div>
          <div className="dir-meta">{summary.meta}</div>
          <div className="dir-progress">
            <span>
              已确认 <b>{summary.confirmed}</b>/{summary.total}
            </span>
            <span className="dir-bars" aria-hidden="true">
              {trip.days.map(day => (
                <i
                  key={day.dayIndex}
                  className={day.status || 'confirmed'}
                  style={{ ['--day-color' as string]: `var(--day-${((day.dayIndex - 1) % 12) + 1})` } as React.CSSProperties}
                />
              ))}
            </span>
          </div>
          <div className="dir-overview-foot">
            <span>{summary.stops} 个地点</span>
            <span>v{trip.version}</span>
          </div>
        </div>

        <nav className="dir-days" aria-label="按天切换">
          {trip.days.map(day => {
            const status = STATUS[day.status || 'confirmed'] || STATUS.confirmed
            const dayConflicts = (derived?.conflicts || []).filter(c => c.dayIndex === day.dayIndex)
            const hasError = dayConflicts.some(c => c.severity === 'error')
            return (
              <button
                key={day.dayIndex}
                type="button"
                className="dir-day"
                aria-current={activeDay === day.dayIndex ? 'true' : undefined}
                onClick={() => setActiveDay(day.dayIndex)}
              >
                <span className="dir-day-no" style={{ ['--day-color' as string]: `var(--day-${((day.dayIndex - 1) % 12) + 1})` } as React.CSSProperties}>
                  {day.dayIndex}
                </span>
                <span className="dir-day-main">
                  <span className="dir-day-title">
                    <b>Day {day.dayIndex}</b>
                    <i>{fmtDate(day.date)}</i>
                  </span>
                  <span className="dir-day-theme">
                    {day.theme || '待定'}
                    {dayConflicts.length > 0 && (
                      <em className={hasError ? 'err' : 'warn'}>
                        <Icon name="warn" /> {dayConflicts.length}
                      </em>
                    )}
                  </span>
                </span>
                <span className={`dir-day-status ${status.cls}`}>{status.label}</span>
              </button>
            )
          })}
        </nav>

        <div className="dir-links">
          <button type="button" className="dir-link" onClick={() => openDrawer('booking')}>
            <Icon name="calendar" />
            <span>行前待办</span>
            <b>{summary.bookings}</b>
          </button>
          <button type="button" className="dir-link" onClick={() => openDrawer('conflict')}>
            <Icon name="warn" />
            <span>冲突提醒</span>
            <b className={summary.conflicts ? 'is-alert' : ''}>{summary.conflicts}</b>
          </button>
          <button type="button" className="dir-link" onClick={openItinerary}>
            <Icon name="panelRight" />
            <span>行程文档</span>
          </button>
          <button type="button" className="dir-link" onClick={() => openDrawer('version')}>
            <Icon name="history" />
            <span>版本历史</span>
            <span className="dir-link-meta">v{trip.version}</span>
          </button>
          <button type="button" className="dir-link" onClick={openImport}>
            <Icon name="download" />
            <span>导入攻略 / 截图</span>
          </button>
          <button type="button" className="dir-link" onClick={openThreads}>
            <Icon name="chat" />
            <span>同行人评论</span>
          </button>
        </div>
      </div>

      <div className="dir-foot">
        <i className="dir-foot-dot" />
        {trip.updatedAt ? `自动保存 · ${relativeTime(trip.updatedAt)}` : `v${trip.version}`}
      </div>
    </aside>
  )
}
