import { useMemo } from 'react'
import { useTripStore } from '../stores/tripStore'
import { useUiStore } from '../stores/uiStore'
import { fmtDate } from '../lib/format'
import { Icon } from '../lib/icons'

/**
 * 对话模式的日签条（demo A 的 sticky strip）。
 * 点某天 = 选中该天并打开行程书；点「行程书」= 打开行程书。
 * 移动端由调用方把「打开」映射成跳转到行程书 Tab。
 */
export function ChatDayStrip({ compact = false, onOpenBook }: { compact?: boolean; onOpenBook?: () => void }) {
  const trip = useTripStore(s => s.trip)
  const activeDay = useUiStore(s => s.activeDay)
  const setActiveDay = useUiStore(s => s.setActiveDay)

  const summary = useMemo(() => {
    if (!trip) return null
    const confirmed = trip.days.filter(d => (d.status || 'confirmed') === 'confirmed').length
    return { confirmed, total: trip.days.length }
  }, [trip])

  if (!trip || !summary) return null

  const pick = (dayIndex: number) => {
    setActiveDay(dayIndex, true)
    onOpenBook?.()
  }

  return (
    <div className={`chat-daystrip${compact ? ' compact' : ''}`} aria-label="行程日签">
      {!compact && (
        <div className="cds-progress">
          <span>已确认</span>
          <b>
            {summary.confirmed}/{summary.total}
          </b>
          <span className="cds-bars" aria-hidden="true">
            {trip.days.map(day => (
              <i key={day.dayIndex} className={day.status || 'confirmed'} />
            ))}
          </span>
        </div>
      )}
      <div className="cds-days" role="tablist" aria-label="按天切换">
        {trip.days.map(day => (
          <button
            key={day.dayIndex}
            type="button"
            role="tab"
            aria-selected={activeDay === day.dayIndex}
            className="cds-day"
            onClick={() => pick(day.dayIndex)}
          >
            <b>Day {day.dayIndex}</b>
            <span>{fmtDate(day.date)}</span>
          </button>
        ))}
      </div>
      {onOpenBook && (
        <button type="button" className="cds-book" onClick={onOpenBook} title="打开行程书">
          <Icon name="panelRight" />
          <span>行程书</span>
        </button>
      )}
    </div>
  )
}
