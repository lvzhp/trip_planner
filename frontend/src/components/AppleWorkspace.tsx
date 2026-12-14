import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode, RefObject } from 'react'
import type { Activity, ActivityType, Day, Stop } from '../types'
import type { MapController } from '../map/controller'
import { useTripStore } from '../stores/tripStore'
import { useUiStore } from '../stores/uiStore'
import { MapPane } from './MapPane'
import { Icon } from '../lib/icons'
import { fmtDate, fmtHM } from '../lib/format'

interface Props {
  readonly: boolean
  mobile: boolean
  chat: ReactNode
  mapRef: RefObject<MapController | null>
  onEditStop: (stopId: string, dayIndex: number) => void
  onEditActivity: (stopId: string, activityId: string, dayIndex: number) => void
  onConfirmDay: (dayIndex: number, advance: boolean) => void
  onOpenConflicts: () => void
}

interface Row {
  stop: Stop
  act: Activity | null
  key: string
  time: string
  end: string
  title: string
  meta: string
  type: string
}

const TYPE_LABEL: Record<ActivityType, string> = {
  visit: '景点',
  meal: '餐饮',
  stay: '住宿',
  long_transit: '长途',
  free: '休息',
}

function statusOf(day: Day) {
  const s = day.status || 'confirmed'
  return {
    cls: s,
    label: s === 'confirmed' ? '已确认' : s === 'proposed' ? '待确认' : '骨架',
  }
}

function periodOf(start: string) {
  const h = Number((start || '09:00').split(':')[0])
  return h < 12 ? '上午' : h < 18 ? '下午' : '晚上'
}

export function AppleWorkspace({
  readonly,
  mobile,
  chat,
  mapRef,
  onEditStop,
  onEditActivity,
  onConfirmDay,
  onOpenConflicts,
}: Props) {
  const trip = useTripStore(s => s.trip)
  const derived = useTripStore(s => s.derived)
  const activeDay = useUiStore(s => s.activeDay)
  const setActiveDay = useUiStore(s => s.setActiveDay)
  const [selected, setSelected] = useState<{ stopId: string; activityId: string | null; dayIndex: number } | null>(null)
  const [inspector, setInspector] = useState<'closed' | 'detail' | 'chat'>('closed')
  const [sheet, setSheet] = useState<'peek' | 'half' | 'full'>('half')
  const railRef = useRef<HTMLElement | null>(null)
  const dragRef = useRef<{ startY: number; startOffset: number; moved: boolean; pointerId: number } | null>(null)

  useEffect(() => {
    // U7：外观作用域统一走 [data-appearance="apple"]，不再用皮肤 class
    document.body.dataset.appearance = 'apple'
    return () => {
      delete document.body.dataset.appearance
    }
  }, [])

  const day = useMemo(() => {
    if (!trip) return null
    return trip.days.find(d => d.dayIndex === activeDay) || trip.days[0] || null
  }, [trip, activeDay])

  const rows: Row[] = useMemo(() => {
    if (!day) return []
    return day.stops.flatMap((stop): Row[] => {
      const acts = stop.activities || []
      if (!acts.length) {
        return [{
          stop,
          act: null,
          key: `${stop.stopId}:`,
          time: '—',
          end: '',
          title: stop.poi.name,
          meta: stop.poi.address || '',
          type: '停留',
        }]
      }
      return acts.map(act => ({
        stop,
        act,
        key: `${stop.stopId}:${act.activityId}`,
        time: fmtHM(act.timeWindow.start),
        end: fmtHM(act.timeWindow.end),
        title: act.title,
        meta: [stop.poi.name, act.note || act.tips?.[0] || ''].filter(Boolean).join(' · '),
        type: TYPE_LABEL[act.type] || '停留',
      }))
    })
  }, [day])

  const groups = useMemo(() => {
    const order = ['上午', '下午', '晚上', '其他']
    const map = new Map<string, Row[]>()
    rows.forEach(row => {
      const g = row.time === '—' ? '其他' : periodOf(row.time)
      if (!map.has(g)) map.set(g, [])
      map.get(g)!.push(row)
    })
    return order.filter(g => map.has(g)).map(g => ({ label: g, rows: map.get(g)! }))
  }, [rows])

  const confirmedCount = trip?.days.filter(d => (d.status || 'confirmed') === 'confirmed').length || 0
  const totalStops = trip?.days.reduce((n, d) => n + d.stops.length, 0) || 0
  const routeLabel = trip?.constraints?.origin && trip?.constraints?.destination
    ? `${trip.constraints.origin} → ${trip.constraints.destination}`
    : null
  const tripMeta = [
    routeLabel,
    `${trip?.constraints?.travelers || 2} 人`,
    `已确认 ${confirmedCount}/${trip?.days.length || 0}`,
  ].filter(Boolean).join(' · ')
  const dayIndex = day?.dayIndex || activeDay
  const status = day ? statusOf(day) : null
  const selectedRow = selected
    ? rows.find(row => row.stop.stopId === selected.stopId && (row.act?.activityId || null) === selected.activityId) || null
    : null
  const first = rows.find(row => row.time !== '—')?.time || '—'
  const last = [...rows].reverse().find(row => row.end && row.end !== '—')?.end || '—'
  const dayConflicts = derived?.conflicts.filter(c => c.dayIndex === dayIndex) || []

  function openDetail(row: Row) {
    setActiveDay(dayIndex, true)
    setSelected({ stopId: row.stop.stopId, activityId: row.act?.activityId || null, dayIndex })
    setInspector('detail')
    mapRef.current?.centerOn(row.stop.stopId)
    mapRef.current?.selectStop(row.stop.stopId, true)
  }

  function handleMarker(stopId: string, markerDay: number) {
    if (markerDay !== activeDay) setActiveDay(markerDay, true)
    const markerStop = trip?.days.find(d => d.dayIndex === markerDay)?.stops.find(s => s.stopId === stopId)
    if (!markerStop) return
    const act = markerStop.activities?.[0] || null
    setSelected({ stopId, activityId: act?.activityId || null, dayIndex: markerDay })
    setInspector('detail')
    mapRef.current?.centerOn(stopId)
  }

  function switchDay(next: number) {
    setActiveDay(next, true)
    setSelected(null)
    if (inspector === 'detail') setInspector('closed')
    if (mobile) setSheet('half')
  }

  function openChat() {
    setInspector('chat')
  }

  function closeInspector() {
    setInspector('closed')
  }

  function confirmDay() {
    if (readonly || !day) return
    onConfirmDay(day.dayIndex, true)
  }

  function editSelected() {
    if (!selectedRow || readonly) return
    if (selectedRow.act) onEditActivity(selectedRow.stop.stopId, selectedRow.act.activityId, selectedRow.stop.dayIndex ?? dayIndex)
    else onEditStop(selectedRow.stop.stopId, selectedRow.stop.dayIndex ?? dayIndex)
  }

  /* mobile sheet drag */
  function sheetOffset() {
    const h = railRef.current?.offsetHeight || 600
    return sheet === 'full' ? 0 : sheet === 'half' ? Math.round(h * 0.36) : Math.max(0, h - 136)
  }

  function onGripDown(e: React.PointerEvent<HTMLDivElement>) {
    if (!mobile) return
    const startOffset = sheetOffset()
    dragRef.current = { startY: e.clientY, startOffset, moved: false, pointerId: e.pointerId }
    railRef.current?.classList.add('dragging')
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    e.preventDefault()
  }

  function onGripMove(e: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    const rail = railRef.current
    if (!drag || !rail) return
    if (Math.abs(e.clientY - drag.startY) > 4) drag.moved = true
    const h = rail.offsetHeight || 600
    const max = Math.max(0, h - 136)
    const offset = Math.max(0, Math.min(max, drag.startOffset + e.clientY - drag.startY))
    rail.style.transform = `translateY(${offset}px)`
  }

  function onGripUp(e: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    const rail = railRef.current
    if (!drag || !rail) return
    dragRef.current = null
    rail.classList.remove('dragging')
    const current = (() => {
      const m = /translateY\(([-\d.]+)px\)/.exec(rail.style.transform || '')
      return m ? Number(m[1]) : drag.startOffset
    })()
    rail.style.transform = ''
    if (!drag.moved) {
      setSheet(sheet === 'peek' ? 'half' : sheet === 'half' ? 'full' : 'peek')
    } else {
      const h = rail.offsetHeight || 600
      const max = Math.max(0, h - 136)
      const half = Math.round(h * 0.36)
      const targets: Array<['full' | 'half' | 'peek', number]> = [['full', 0], ['half', half], ['peek', max]]
      targets.sort((a, b) => Math.abs(a[1] - current) - Math.abs(b[1] - current))
      setSheet(targets[0][0])
    }
    try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
  }

  if (!trip || !day) return null

  const dayStyle = { '--n': Math.max(1, trip.days.length), '--i': Math.max(0, trip.days.findIndex(d => d.dayIndex === dayIndex)) } as CSSProperties

  return (
    <div className="apple-workspace">
      <aside className="apple-rail" ref={railRef} data-sheet={sheet} aria-label="行程时间线">
        <div
          className="apple-sheet-grip"
          role="button"
          tabIndex={0}
          aria-label="调整行程面板高度"
          onPointerDown={onGripDown}
          onPointerMove={onGripMove}
          onPointerUp={onGripUp}
          onKeyDown={e => {
            if (e.key === 'ArrowUp' || e.key === 'Enter') setSheet(sheet === 'peek' ? 'half' : 'full')
            if (e.key === 'ArrowDown') setSheet(sheet === 'full' ? 'half' : 'peek')
          }}
        >
          <i />
        </div>

        <div className="apple-rail-scroll">
          <header className="apple-trip-head">
            <p className="apple-eyebrow">TRIP / {trip.days.length} DAYS</p>
            <h1>{trip.title || '未命名行程'}</h1>
            <p className="apple-trip-sub">{tripMeta}</p>
            <div className="apple-trip-stats">
              <span><b>{trip.days.length}</b> 天</span>
              <span><b>{totalStops}</b> 站</span>
              <span><b>{first}–{last}</b> 时间窗</span>
            </div>
          </header>

          <nav className="apple-day-strip" style={dayStyle} aria-label="切换天数">
            <span className="apple-day-thumb" aria-hidden="true" />
            {trip.days.map(d => {
              const st = statusOf(d)
              return (
                <button
                  key={d.dayIndex}
                  type="button"
                  className="apple-day-btn"
                  aria-current={d.dayIndex === dayIndex}
                  onClick={() => switchDay(d.dayIndex)}
                >
                  <b>Day {d.dayIndex}</b>
                  <span>{fmtDate(d.date)}</span>
                  <i className={st.cls} aria-hidden="true" />
                </button>
              )
            })}
          </nav>

          <section className="apple-day-area">
            <header className="apple-day-head">
              <p className="apple-day-kicker"><span>DAY {dayIndex}</span><i>·</i><span>{fmtDate(day.date)}</span></p>
              <div className="apple-day-title-row">
                <h2>{day.theme || '当天安排'}</h2>
                {status && <span className={`apple-status ${status.cls}`}>{status.label}</span>}
              </div>
              <p className="apple-day-summary">
                {rows.length} 站 · {first}–{last}
                {dayConflicts.length > 0 && <span className="apple-day-alert"> · {dayConflicts.length} 条提醒</span>}
              </p>
            </header>

            <div className="apple-timeline">
              {groups.map(group => (
                <div className="apple-tl-group" key={group.label}>
                  <p className="apple-tl-label">{group.label}</p>
                  {group.rows.map(row => {
                    const active = selected?.stopId === row.stop.stopId && (selected?.activityId || null) === (row.act?.activityId || null)
                    return (
                      <button
                        type="button"
                        key={row.key}
                        className="apple-row"
                        aria-current={active}
                        onClick={() => openDetail(row)}
                      >
                        <span className="apple-time">{row.time}</span>
                        <span className="apple-dot" aria-hidden="true" />
                        <span className="apple-row-main">
                          <span className="apple-row-title">{row.title}</span>
                          <span className="apple-row-meta">{row.meta}</span>
                        </span>
                        <span className="apple-row-tail">
                          <span className="apple-type">{row.type}</span>
                          <span className="apple-chev" aria-hidden="true"><Icon name="chevronRight" /></span>
                        </span>
                      </button>
                    )
                  })}
                </div>
              ))}
            </div>

            <div className="apple-rail-actions">
              {status?.cls !== 'confirmed' && !readonly && (
                <button type="button" className="apple-link" onClick={confirmDay}>
                  <Icon name="check" /> 确认这一天
                </button>
              )}
              <button type="button" className="apple-link" onClick={openChat}>
                <Icon name="chat" /> 问问 Trace
              </button>
            </div>

            <div className="apple-suggest">
              <span className="apple-suggest-top"><Icon name="sparkle" /> TRACE 建议</span>
              <p>
                {dayConflicts.length
                  ? dayConflicts[0].message
                  : '点一行或地图编号看详情；要改时间、加一站，直接说。'}
              </p>
              <button
                type="button"
                className="apple-link"
                onClick={() => dayConflicts.length ? onOpenConflicts() : openChat()}
              >
                {dayConflicts.length ? '看冲突' : '问问 Trace'}
              </button>
            </div>
          </section>
        </div>
      </aside>

      <section className="apple-map" aria-label="行程地图">
        <MapPane
          compact
          rightInset={0}
          mapRef={mapRef}
          onMarkerClick={handleMarker}
          onBlankClick={() => {
            setSelected(null)
            if (inspector === 'detail') setInspector('closed')
          }}
        />
        <div className="apple-map-top">
          <span className="apple-map-day">DAY {dayIndex}</span>
          <span className="apple-map-title">{day.theme || '当天路线'}</span>
          <span className="apple-map-meta">{rows.length} 站 · {first}–{last}</span>
          <span className="apple-map-copy">© 高德</span>
        </div>
        <button type="button" className="apple-ask" onClick={openChat}>
          <Icon name="sparkle" /> 问问 Trace
        </button>
      </section>

      {inspector !== 'closed' && (
        <aside className="apple-inspector" role="dialog" aria-modal="false" aria-label="行程详情与对话">
          <header className="apple-inspector-head">
            <span>{inspector === 'chat' ? '问问 Trace' : '详情'}</span>
            <button type="button" className="apple-icon-btn" aria-label="关闭" onClick={closeInspector}>
              <Icon name="x" />
            </button>
          </header>
          <div className="apple-tabs" role="tablist" aria-label="详情或对话">
            <button type="button" role="tab" aria-selected={inspector === 'detail'} onClick={() => setInspector('detail')}>详情</button>
            <button type="button" role="tab" aria-selected={inspector === 'chat'} onClick={() => setInspector('chat')}>对话</button>
          </div>
          <div className="apple-inspector-body">
            {inspector === 'chat' ? (
              <div className="apple-chat">{chat}</div>
            ) : selectedRow ? (
              <div className="apple-detail">
                <p className="apple-detail-kicker">DAY {dayIndex} · {selectedRow.time}{selectedRow.end ? `–${selectedRow.end}` : ''}</p>
                <h2>{selectedRow.title}</h2>
                <p className="apple-detail-sub">{selectedRow.stop.poi.name}{selectedRow.stop.poi.address ? ` · ${selectedRow.stop.poi.address}` : ''}</p>
                <div className="apple-detail-rows">
                  <div><span>类型</span><b>{selectedRow.type}</b></div>
                  <div><span>时间</span><b>{selectedRow.time}{selectedRow.end ? `–${selectedRow.end}` : ''}</b></div>
                  {selectedRow.act?.ticket?.priceRange && (
                    <div><span>门票</span><b>¥{selectedRow.act.ticket.priceRange[0]}–{selectedRow.act.ticket.priceRange[1]}</b></div>
                  )}
                </div>
                {selectedRow.act?.note && <p className="apple-detail-note">{selectedRow.act.note}</p>}
                {!!selectedRow.act?.tips?.length && (
                  <ul className="apple-tips">
                    {selectedRow.act.tips.slice(0, 3).map(tip => <li key={tip}>{tip}</li>)}
                  </ul>
                )}
                <div className="apple-detail-actions">
                  <button type="button" className="apple-primary-btn" onClick={() => { mapRef.current?.centerOn(selectedRow.stop.stopId); closeInspector() }}>
                    <Icon name="map" /> 在地图上看
                  </button>
                  {!readonly && (
                    <button type="button" className="apple-secondary-btn" onClick={editSelected}>
                      <Icon name="edit" /> 改这里
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="apple-detail apple-detail-day">
                <p className="apple-detail-kicker">DAY {dayIndex} · {fmtDate(day.date)}</p>
                <h2>{day.theme || '当天安排'}</h2>
                <p className="apple-detail-sub">{rows.length} 站 · {first}–{last}</p>
                <div className="apple-detail-rows">
                  <div><span>状态</span><b>{status?.label || '待确认'}</b></div>
                  <div><span>提醒</span><b>{dayConflicts.length} 条</b></div>
                </div>
                <p className="apple-detail-note">点左侧任一地点，或点地图编号，这里会显示该地点的详情。</p>
                <div className="apple-detail-actions">
                  <button type="button" className="apple-secondary-btn" onClick={openChat}>
                    <Icon name="chat" /> 问问 Trace
                  </button>
                </div>
              </div>
            )}
          </div>
        </aside>
      )}
    </div>
  )
}
