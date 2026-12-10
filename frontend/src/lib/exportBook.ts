import type { Trip } from '../types'
import { fmtDate, fmtHM } from './format'

/**
 * 导出用的独立行程书 DOM（H3）。
 *
 * 不能复用屏上的 `.trip-panel` / `.map-pane`：它们带 sticky、滚动容器、
 * safe-area 与折叠态，截出来的图会丢内容。这里在离屏节点里把全部天、全部
 * 站点一次性铺开，再交给 html-to-image。打印行程单可共用同一份内容结构。
 */
function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c] as string))
}

function activityLine(time: string, title: string): string {
  return `<div style="display:flex;gap:8px;align-items:baseline;margin-top:4px;">
    <span style="flex:none;font-size:11px;font-variant-numeric:tabular-nums;color:var(--text-faint);">${esc(time)}</span>
    <span style="font-size:12.5px;line-height:1.45;color:var(--text);">${esc(title)}</span>
  </div>`
}

export function buildTripBookHtml(trip: Trip): string {
  const days = trip.days || []
  const stopsTotal = days.reduce((sum, day) => sum + day.stops.length, 0)
  const range =
    trip.constraints.dateRange?.start || trip.constraints.dateRange?.end
      ? `${fmtDate(trip.constraints.dateRange?.start)} – ${fmtDate(trip.constraints.dateRange?.end)}`
      : '日期待定'
  const destination =
    trip.constraints.destination ||
    days[0]?.stops[0]?.poi.city ||
    days[0]?.stops[0]?.poi.name ||
    '目的地待定'

  const dayHtml = days
    .map(day => {
      const color = `var(--day-${((day.dayIndex - 1) % 12) + 1})`
      const stops = day.stops
        .map(stop => {
          const acts = stop.activities
            .map(act => activityLine(`${fmtHM(act.timeWindow?.start)}–${fmtHM(act.timeWindow?.end)}`, act.title))
            .join('')
          return `<div style="display:flex;gap:12px;padding:12px 0;border-top:1px solid var(--border);">
            <span style="flex:none;width:24px;height:24px;border-radius:999px;background:${color};color:#fff;font-size:12px;font-weight:700;display:flex;align-items:center;justify-content:center;">${stop.seq}</span>
            <div style="min-width:0;flex:1;">
              <div style="font-size:14px;font-weight:650;color:var(--text);">${esc(stop.poi.name)}</div>
              ${stop.poi.city || stop.poi.address ? `<div style="font-size:11px;color:var(--text-faint);margin-top:2px;">${esc([stop.poi.city, stop.poi.address].filter(Boolean).join(' · '))}</div>` : ''}
              <div style="margin-top:6px;">${acts || '<span style="font-size:12px;color:var(--text-faint);">暂无具体安排</span>'}</div>
            </div>
          </div>`
        })
        .join('')
      return `<section style="margin-top:22px;">
        <div style="display:flex;align-items:baseline;gap:8px;border-bottom:2px solid ${color};padding-bottom:8px;">
          <span style="width:10px;height:10px;border-radius:999px;background:${color};flex:none;"></span>
          <strong style="font-size:17px;color:var(--text);">Day ${day.dayIndex}</strong>
          <span style="font-size:13px;color:var(--text);">${esc(day.theme || '暂无主题')}</span>
          <span style="margin-left:auto;font-size:11px;color:var(--text-faint);">${esc(fmtDate(day.date))} · ${day.stops.length} 站</span>
        </div>
        ${stops || '<div style="padding:14px 0;font-size:12px;color:var(--text-faint);">这一天还没有安排。</div>'}
      </section>`
    })
    .join('')

  return `<div style="width:760px;box-sizing:border-box;padding:40px 44px 48px;background:var(--bg);color:var(--text);font-family:var(--font-sans);-webkit-font-smoothing:antialiased;">
    <header style="border-bottom:1px solid var(--border);padding-bottom:18px;">
      <div style="font-size:12px;font-weight:700;letter-spacing:.08em;color:var(--text-faint);text-transform:uppercase;">Trace Planner · 行程书</div>
      <h1 style="margin:8px 0 6px;font-size:28px;line-height:1.2;letter-spacing:-.02em;">${esc(trip.title || '我的行程')}</h1>
      <div style="display:flex;flex-wrap:wrap;gap:6px 16px;font-size:12.5px;color:var(--text-muted);">
        <span>${esc(destination)}</span>
        <span>${esc(range)}</span>
        <span>${days.length} 天</span>
        <span>${stopsTotal} 个地点</span>
        <span>${trip.constraints.travelers} 人</span>
      </div>
    </header>
    ${dayHtml || '<div style="padding:28px 0;font-size:13px;color:var(--text-faint);">这份行程还没有安排。</div>'}
  </div>`
}

/** 离屏渲染行程书并截图；调用方负责把 dataUrl 交给用户。 */
export async function exportTripBookImage(trip: Trip, pixelRatio = 2): Promise<string> {
  const host = document.createElement('div')
  host.setAttribute('aria-hidden', 'true')
  host.style.cssText = 'position:fixed;left:-100000px;top:0;z-index:-1;pointer-events:none;'
  host.innerHTML = buildTripBookHtml(trip)
  document.body.appendChild(host)
  try {
    const { toPng } = await import('html-to-image')
    return await toPng(host.firstElementChild as HTMLElement, {
      backgroundColor: 'transparent',
      pixelRatio,
      cacheBust: true,
      skipFonts: true,
    })
  } finally {
    host.remove()
  }
}
