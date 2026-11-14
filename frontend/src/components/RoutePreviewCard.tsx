import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { RoutePreview, RoutePreviewOption } from '../types'
import { Icon } from '../lib/icons'
import { RoutePreviewMap } from './RoutePreviewMap'
import { onTabListKeyDown } from '../lib/a11y'

function fmtKm(km?: number | null): string {
  if (km == null) return '里程待核实'
  if (km >= 100) return `${Math.round(km)} km`
  return `${Math.round(km * 10) / 10} km`
}

function fmtMinutes(minutes?: number | null): string {
  if (minutes == null) return '时长待核实'
  const total = Math.max(0, Math.round(minutes))
  const hours = Math.floor(total / 60)
  const mins = total % 60
  if (hours && mins) return `${hours}h${mins}min`
  if (hours) return `${hours}h`
  return `${mins}min`
}

function OptionTabs({
  options,
  activeId,
  onSelect,
}: {
  options: RoutePreviewOption[]
  activeId: string
  onSelect: (id: string) => void
}) {
  return (
    <div
      className="rpc-tabs"
      role="tablist"
      aria-label="路线方案"
      onKeyDown={event => onTabListKeyDown(event, index => onSelect(options[index].optionId))}
    >
      {options.map(option => (
        <button
          key={option.optionId}
          type="button"
          role="tab"
          aria-selected={activeId === option.optionId}
          tabIndex={activeId === option.optionId ? 0 : -1}
          className={`rpc-tab${activeId === option.optionId ? ' active' : ''}${
            option.recommended ? ' recommended' : ''
          }`}
          onClick={() => onSelect(option.optionId)}
        >
          <span className="rpc-tab-label">
            {option.label}
            {option.recommended && <em>推荐</em>}
          </span>
          <span className="rpc-tab-meta">
            {fmtKm(option.totalDistanceKm)} · {fmtMinutes(option.totalMinutes)}
          </span>
        </button>
      ))}
    </div>
  )
}

function OptionBody({ option, large }: { option: RoutePreviewOption; large?: boolean }) {
  return (
    <div className={`rpc-body${large ? ' rpc-body-large' : ''}`} role="tabpanel">
      <RoutePreviewMap
        key={`${option.optionId}-${large ? 'large' : 'card'}`}
        option={option}
      />
      <div className="rpc-summary">
        <span>
          <strong>{fmtKm(option.totalDistanceKm)}</strong> 全程
        </span>
        <span>
          <strong>{fmtMinutes(option.totalMinutes)}</strong> 驾车
        </span>
        <span>
          <strong>{option.stops.length}</strong> 个点
        </span>
      </div>
      {!!option.warnings?.length && (
        <div className="rpc-warnings" role="note">
          {option.warnings.map((warning, index) => (
            <span key={index}>
              <Icon name="warn" /> {warning}
            </span>
          ))}
        </div>
      )}
      <div className={`rpc-legs${large ? ' rpc-legs-large' : ''}`} key={option.optionId}>
        {option.legs.map((leg, index) => (
          <div
            className={`rpc-leg${leg.minutes == null ? ' pending' : ''}`}
            key={`${leg.fromName}-${leg.toName}-${index}`}
          >
            <span className="rpc-leg-index">{index + 1}</span>
            <span className="rpc-leg-route">
              {leg.fromName}
              <Icon name="arrowUpRight" />
              {leg.toName}
            </span>
            <span className="rpc-leg-meta">
              {leg.distanceKm != null ? fmtKm(leg.distanceKm) : '里程待核实'}
              {leg.minutes != null ? ` · ${fmtMinutes(leg.minutes)}` : ''}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

/**
 * 对话内路线预览卡（不是主地图）：1–4 个方案 tab，每个 tab 一张小地图 +
 * 全程里程/驾车时长 + 分段明细。窄屏/宽屏都限制宽度；点「放大地图」进悬浮层，
 * 悬浮层里给足地图高度和分段列表，避免在聊天流里被压成一条细线。
 */
export function RoutePreviewCard({ preview }: { preview: RoutePreview }) {
  const options = preview.options || []
  const [activeId, setActiveId] = useState(options[0]?.optionId || '')
  const [expanded, setExpanded] = useState(false)
  const active = options.find(option => option.optionId === activeId) || options[0]

  useEffect(() => {
    if (!expanded) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false)
    }
    document.addEventListener('keydown', onKey)
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = previous
    }
  }, [expanded])

  if (!options.length) return null

  const modal = expanded
    ? createPortal(
        <div
          className="rpm-modal-scrim"
          role="presentation"
          onClick={event => {
            if (event.target === event.currentTarget) setExpanded(false)
          }}
        >
          <section
            className="rpm-modal"
            role="dialog"
            aria-modal="true"
            aria-label={`${preview.title} · 放大地图`}
          >
            <div className="rpm-modal-head">
              <span className="rpc-icon">
                <Icon name="map" />
              </span>
              <div className="rpc-title">
                <strong>{preview.title}</strong>
                {preview.intro && <span>{preview.intro}</span>}
              </div>
              <button
                type="button"
                className="rpm-modal-close"
                aria-label="关闭地图"
                onClick={() => setExpanded(false)}
              >
                <Icon name="x" />
              </button>
            </div>
            <OptionTabs options={options} activeId={active?.optionId || ''} onSelect={setActiveId} />
            {active && <OptionBody option={active} large />}
            {preview.note && <div className="rpc-note">{preview.note}</div>}
          </section>
        </div>,
        document.body,
      )
    : null

  return (
    <div className="route-preview-card" aria-label="路线预览">
      <div className="rpc-head">
        <span className="rpc-icon">
          <Icon name="map" />
        </span>
        <div className="rpc-title">
          <strong>{preview.title}</strong>
          {preview.intro && <span>{preview.intro}</span>}
        </div>
        <span className="chip rpc-count">{options.length} 个方案</span>
        <button
          type="button"
          className="rpc-expand"
          onClick={() => setExpanded(true)}
          aria-label="放大地图"
          title="在悬浮层里完整查看路线"
        >
          <Icon name="maximize" />
          <span>放大地图</span>
        </button>
      </div>

      <OptionTabs options={options} activeId={active?.optionId || ''} onSelect={setActiveId} />
      {active && <OptionBody option={active} />}
      {preview.note && <div className="rpc-note">{preview.note}</div>}

      {modal}
    </div>
  )
}
