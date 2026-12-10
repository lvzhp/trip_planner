import { Icon } from '../lib/icons'

/**
 * F6-v2：破坏性变更先确认。
 * 与 F6-v1 的「变更确认条」不同——这张卡出现在写入**之前**：后端只发
 * `pending_patch`，用户点「确认执行」后才真正落盘并发 `plan_patch`。
 */
export function PendingPatchCard({
  reason,
  summary,
  dayIndexes,
  busy,
  onConfirm,
  onCancel,
}: {
  reason: string
  summary?: string | null
  dayIndexes?: number[]
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const days = (dayIndexes || []).filter(Number.isFinite)
  return (
    <div className="pending-patch-card" role="alertdialog" aria-label="破坏性变更确认">
      <div className="ppc-head">
        <Icon name="warn" />
        <span>这次改动会先挂起，等你确认</span>
      </div>
      <div className="ppc-reason">
        {reason}
        {days.length > 0 && (
          <span className="ppc-days"> · Day {days.join(' / ')}</span>
        )}
      </div>
      {summary && <div className="ppc-summary">{summary}</div>}
      <div className="ppc-actions">
        <button
          type="button"
          className="ppc-btn primary"
          disabled={busy}
          onClick={onConfirm}
        >
          {busy ? '执行中…' : '确认执行'}
        </button>
        <button type="button" className="ppc-btn" disabled={busy} onClick={onCancel}>
          取消
        </button>
      </div>
    </div>
  )
}
