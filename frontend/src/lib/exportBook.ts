import type { Day, Trip } from '../types'
import { cssVarColor, dayColor, fmtDate, fmtDur, fmtHM } from './format'
import { renderThumbSvg } from '../map/MapCanvas'

/**
 * 导出用的独立行程书 DOM（U6 / H3 / N2）。
 *
 * 不能复用屏上的 `.trip-panel` / `.map-pane`：它们带 sticky、滚动容器、
 * safe-area 与折叠态，截出来的图会丢内容。这里在离屏节点里把全部天一次
 * 铺开，固定 750px 宽，供 html-to-image 与打印共用。
 *
 * 颜色在构建时从 token 取计算值：打印 iframe 里没有主文档的 CSS 变量。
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

const MODE_LABEL: Record<string, string> = {
  walk: '步行',
  drive: '驾车',
  transit: '区间车',
  flight: '航班',
  train: '火车',
  self_drive: '自驾',
}

interface BookPalette {
  bg: string
  text: string
  muted: string
  faint: string
  border: string
  surface: string
  font: string
}

function palette(): BookPalette {
  const font =
    typeof document !== 'undefined'
      ? getComputedStyle(document.documentElement).getPropertyValue('--font-sans').trim()
      : ''
  return {
    bg: cssVarColor('--bg', '#FFFFFF'),
    text: cssVarColor('--text', '#1D1D1F'),
    muted: cssVarColor('--text-muted', '#6E6E73'),
    faint: cssVarColor('--text-faint', '#8E8E93'),
    border: cssVarColor('--border', 'rgba(60,60,67,0.16)'),
    surface: cssVarColor('--surface', '#F5F5F7'),
    font: font || '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
  }
}

function timeRange(day: Day): string {
  // 住宿只代表作息上限（23:30 睡觉），不该把每天的结束时间都拉成午夜
  const activities = day.stops.flatMap(stop => stop.activities)
  const awake = activities.filter(act => act.type !== 'stay')
  const pool = awake.length ? awake : activities
  const starts = pool.map(act => act.timeWindow?.start).filter(Boolean) as string[]
  const ends = pool.map(act => act.timeWindow?.end).filter(Boolean) as string[]
  if (!starts.length) return '时间待定'
  starts.sort()
  ends.sort()
  return `${fmtHM(starts[0])}–${fmtHM(ends[ends.length - 1])}`
}

function placeLine(day: Day): string {
  const names = day.stops.map(stop => stop.poi.name).filter(Boolean)
  if (!names.length) return '暂无地点'
  if (names.length <= 4) return names.join(' → ')
  return `${names.slice(0, 3).join(' → ')} 等 ${names.length} 站`
}

/** 当天交通按方式聚合：分钟数大的在前。 */
function transitLine(day: Day): string {
  const byMode = new Map<string, number>()
  for (const stop of day.stops) {
    for (const act of stop.activities) {
      const leg = act.transitFromPrev
      if (!leg || !leg.minutes || leg.minutes <= 0) continue
      byMode.set(leg.mode, (byMode.get(leg.mode) || 0) + leg.minutes)
    }
  }
  if (byMode.size === 0) return '以市内步行为主'
  return [...byMode.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([mode, minutes]) => `${MODE_LABEL[mode] || mode} ${fmtDur(minutes)}`)
    .join(' · ')
}

function summaryRow(label: string, value: string, p: BookPalette): string {
  return `<div style="display:flex;gap:10px;align-items:baseline;font-size:12.5px;line-height:1.5;">
    <span style="flex:none;width:30px;color:${p.faint};">${label}</span>
    <span style="min-width:0;color:${p.text};">${esc(value)}</span>
  </div>`
}

export function buildTripBookHtml(trip: Trip, opts: { shareUrl?: string } = {}): string {
  const p = palette()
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

  const points: [number, number][] = []
  const colors: string[] = []
  for (const day of days) {
    for (const stop of day.stops) {
      if (stop.poi.lng != null && stop.poi.lat != null) {
        points.push([stop.poi.lng, stop.poi.lat])
        colors.push(dayColor(day.dayIndex))
      }
    }
  }
  const thumb =
    points.length >= 2
      ? `<div style="margin-top:18px;border:1px solid ${p.border};border-radius:12px;overflow:hidden;background:${p.surface};">
          <svg viewBox="0 0 320 150" width="100%" height="150" style="display:block;" xmlns="http://www.w3.org/2000/svg">${renderThumbSvg(points, colors)}</svg>
        </div>`
      : ''

  const dayHtml = days
    .map(day => {
      const color = dayColor(day.dayIndex)
      const status = (day.status || 'confirmed') === 'confirmed' ? '已确认' : '待确认'
      return `<section style="margin-top:24px;padding-left:14px;border-left:3px solid ${color};">
        <div style="display:flex;align-items:baseline;gap:8px;">
          <span style="width:9px;height:9px;border-radius:999px;background:${color};flex:none;"></span>
          <strong style="font-size:15px;font-weight:700;color:${p.text};">Day ${day.dayIndex}</strong>
          <span style="font-size:13px;color:${p.text};min-width:0;">${esc(day.theme || '暂无主题')}</span>
          <span style="margin-left:auto;flex:none;font-size:11px;color:${p.faint};">${esc(fmtDate(day.date))} · ${status}</span>
        </div>
        <div style="margin-top:8px;display:flex;flex-direction:column;gap:3px;">
          ${summaryRow('时间', timeRange(day), p)}
          ${summaryRow('地点', placeLine(day), p)}
          ${summaryRow('交通', transitLine(day), p)}
        </div>
      </section>`
    })
    .join('')

  return `<div style="width:750px;box-sizing:border-box;padding:40px 44px 36px;background:${p.bg};color:${p.text};font-family:${esc(p.font)};-webkit-font-smoothing:antialiased;">
    <header style="border-bottom:1px solid ${p.border};padding-bottom:16px;">
      <div style="font-size:12px;font-weight:700;letter-spacing:.08em;color:${p.faint};text-transform:uppercase;">Trace Planner · 行程书</div>
      <h1 style="margin:8px 0 6px;font-size:28px;line-height:1.2;letter-spacing:-.02em;color:${p.text};">${esc(trip.title || '我的行程')}</h1>
      <div style="display:flex;flex-wrap:wrap;gap:6px 16px;font-size:12.5px;color:${p.muted};">
        <span>${esc(destination)}</span>
        <span>${esc(range)}</span>
        <span>${days.length} 天</span>
        <span>${stopsTotal} 个地点</span>
        <span>${esc(trip.constraints.travelers)} 人</span>
      </div>
    </header>
    ${thumb}
    ${dayHtml || `<div style="padding:28px 0;font-size:13px;color:${p.faint};">这份行程还没有安排。</div>`}
    <footer style="margin-top:30px;padding-top:14px;border-top:1px solid ${p.border};display:flex;align-items:flex-end;justify-content:space-between;gap:16px;">
      <div style="min-width:0;">
        <div style="font-size:12px;font-weight:600;color:${p.text};">在微信小程序打开「Trace Planner」</div>
        ${opts.shareUrl ? `<div style="margin-top:2px;font-size:11px;color:${p.muted};word-break:break-all;">${esc(opts.shareUrl)}</div>` : ''}
      </div>
      <div style="flex:none;font-size:11px;color:${p.faint};">由 Trace Planner 生成</div>
    </footer>
  </div>`
}

/** 离屏渲染行程书并截图；调用方负责把 dataUrl 交给用户。 */
export async function exportTripBookImage(
  trip: Trip,
  opts: { shareUrl?: string } = {},
  pixelRatio = 2,
): Promise<string> {
  const host = document.createElement('div')
  host.setAttribute('aria-hidden', 'true')
  host.style.cssText = 'position:fixed;left:-100000px;top:0;z-index:-1;pointer-events:none;'
  host.innerHTML = buildTripBookHtml(trip, opts)
  document.body.appendChild(host)
  try {
    const { toPng } = await import('html-to-image')
    return await toPng(host.firstElementChild as HTMLElement, {
      backgroundColor: '#FFFFFF',
      pixelRatio,
      cacheBust: true,
      skipFonts: true,
    })
  } finally {
    host.remove()
  }
}

/** 打印同一份版式（N2）：隐藏 iframe 里排版，不依赖屏上折叠态。 */
export function printTripBook(trip: Trip, opts: { shareUrl?: string } = {}): boolean {
  const host = document.createElement('iframe')
  host.setAttribute('aria-hidden', 'true')
  host.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;'
  document.body.appendChild(host)
  const doc = host.contentDocument
  if (!doc) {
    host.remove()
    return false
  }
  const book = buildTripBookHtml(trip, opts).replace(/^<div style="/, '<div class="book" style="')
  doc.open()
  doc.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(trip.title || '行程单')}</title>
    <style>
      @page { size: A4; margin: 12mm; }
      html, body { margin: 0; padding: 0; background: #fff; }
      .book { width: auto !important; max-width: 750px; margin: 0 auto; padding: 0 !important; }
      section { break-inside: avoid; }
    </style></head><body>${book}</body></html>`)
  doc.close()
  // 等 iframe 完成一次布局再打印；onload 在 about:blank 上可能已经错过
  window.setTimeout(() => {
    host.contentWindow?.focus()
    host.contentWindow?.print()
    window.setTimeout(() => host.remove(), 1000)
  }, 80)
  return true
}
