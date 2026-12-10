import type { ReactNode } from 'react'
import { fmtDur } from '../lib/format'
import { SourceLink } from './SourceLink'

/**
 * 工具结果卡注册表（U3）。
 * 工具结果是数据，不是文案：按工具名渲染成可扫读的小卡，
 * 原始 JSON 只留在「原始数据」里。
 */

const SHORT_DAYS: Record<string, string> = {
  mon: '一',
  tue: '二',
  wed: '三',
  thu: '四',
  fri: '五',
  sat: '六',
  sun: '日',
}

function hostOf(url?: string | null): string {
  if (!url) return ''
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

function daysLabel(days?: string[] | null): string {
  if (!days?.length) return '每天'
  return days.map(day => SHORT_DAYS[day] || day).join('、')
}

function SearchPoiCard({ results }: { results: any[] }) {
  if (!Array.isArray(results) || results.length === 0) return null
  const shown = results.slice(0, 3)
  const rest = results.slice(3)
  const row = (poi: any, index: number) => (
    <li key={poi?.sourceRef || index}>
      <span className="tc-name">{poi?.name || '未命名地点'}</span>
      {(poi?.address || poi?.city) && (
        <span className="tc-sub">{poi?.address || poi?.city}</span>
      )}
    </li>
  )
  return (
    <div className="tool-card">
      <div className="tc-head">地点</div>
      <ul className="tc-list">{shown.map(row)}</ul>
      {rest.length > 0 && (
        <details className="tc-more">
          <summary>还有 {rest.length} 个</summary>
          <ul className="tc-list">{rest.map(row)}</ul>
        </details>
      )}
    </div>
  )
}

function RouteCard({ data }: { data: any }) {
  if (!data) return null
  const distance = Number(data.distanceKm)
  return (
    <div className="tool-card">
      <div className="tc-route">
        <span className="tc-name">{data.fromPoi || '起点'}</span>
        <span className="tc-arrow">→</span>
        <span className="tc-name">{data.toPoi || '终点'}</span>
      </div>
      <div className="tc-metrics">
        {Number.isFinite(distance) ? <b>{distance} km</b> : null}
        <span>{fmtDur(data.minutes)}</span>
        {data.roadRefs?.length ? <span>{data.roadRefs.join(' / ')}</span> : null}
        {data.tolls ? <span>过路费 ¥{data.tolls}</span> : null}
      </div>
    </div>
  )
}

function WeatherCard({ data }: { data: any }) {
  if (!data) return null
  const range =
    data.low != null && data.high != null ? `${data.low}–${data.high}℃` : null
  return (
    <div className="tool-card">
      <div className="tc-route">
        <span className="tc-name">{data.city || '天气'}</span>
        {data.date && <span className="tc-sub">{data.date}</span>}
      </div>
      <div className="tc-metrics">
        <span>{data.summary || '—'}</span>
        {range && <b>{range}</b>}
        {data.wind && !String(data.summary || '').includes(data.wind) ? (
          <span>{data.wind}</span>
        ) : null}
      </div>
    </div>
  )
}

function OpeningHoursCard({ data }: { data: any }) {
  if (!data) return null
  const value = data.value || {}
  const regular: any[] = Array.isArray(value.regular) ? value.regular : []
  const closedDays: string[] = Array.isArray(value.closedDays) ? value.closedDays : []
  const closedDates: string[] = Array.isArray(value.closedDates) ? value.closedDates : []
  const verified = data.status === 'verified'
  return (
    <div className="tool-card">
      <div className="tc-head">
        营业时间{verified ? '' : ' · 待核实'}
      </div>
      {regular.length > 0 ? (
        <ul className="tc-list">
          {regular.map((period, index) => (
            <li key={index}>
              <span className="tc-name">{daysLabel(period.days)}</span>
              <span className="tc-sub">
                {period.open || '—'}–{period.close || '—'}
                {period.lastEntry ? ` · 最晚入园 ${period.lastEntry}` : ''}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <div className="tc-sub">
          {data.amapBusinessTime || value.note || '暂无可核实的营业时间'}
        </div>
      )}
      {(closedDays.length > 0 || closedDates.length > 0) && (
        <div className="tc-warn">
          {closedDays.length > 0 && `每周${closedDays.map(day => SHORT_DAYS[day] || day).join('、')}闭馆`}
          {closedDays.length > 0 && closedDates.length > 0 ? '；' : ''}
          {closedDates.length > 0 && `${closedDates.join('、')} 闭馆`}
        </div>
      )}
      {value.note && regular.length > 0 && <div className="tc-sub">{value.note}</div>}
    </div>
  )
}

function SourcesCard({ items }: { items: any[] }) {
  const list = (Array.isArray(items) ? items : []).filter(item => item?.url)
  if (list.length === 0) return null
  const shown = list.slice(0, 3)
  const rest = list.slice(3)
  const row = (item: any, index: number) => (
    <li key={item.sourceRef || item.url || index}>
      <SourceLink url={item.url} label={item.title || hostOf(item.url)} name={item.title} className="source-link-row" />
    </li>
  )
  return (
    <div className="tool-card">
      <div className="tc-head">来源</div>
      <ul className="tc-list tc-links">{shown.map(row)}</ul>
      {rest.length > 0 && (
        <details className="tc-more">
          <summary>还有 {rest.length} 条</summary>
          <ul className="tc-list tc-links">{rest.map(row)}</ul>
        </details>
      )}
    </div>
  )
}

export function hasToolCard(tool: string): boolean {
  return [
    'search_poi',
    'plan_route',
    'get_weather',
    'opening_hours_lookup',
    'web_search',
    'fetch_page',
  ].includes(tool)
}

export function ToolResultCard({ tool, data }: { tool: string; data: any }): ReactNode {
  if (!data) return null
  switch (tool) {
    case 'search_poi':
      return <SearchPoiCard results={data.results} />
    case 'plan_route':
      return <RouteCard data={data} />
    case 'get_weather':
      return <WeatherCard data={data} />
    case 'opening_hours_lookup':
      return <OpeningHoursCard data={data} />
    case 'web_search':
      return <SourcesCard items={data.results} />
    case 'fetch_page':
      return <SourcesCard items={[data]} />
    default:
      return null
  }
}
