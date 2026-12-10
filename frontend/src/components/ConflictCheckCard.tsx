import type { Conflict } from '../types'
import { conflictTypeLabel, Icon } from '../lib/icons'
import { useUiStore } from '../stores/uiStore'

/**
 * F5：点「检查硬伤」后，把当前校验器结果摊开给用户。
 * 这里只展示快照，不自动改行程；「忽略」只影响本次展示。
 */
export function ConflictCheckCard({
  conflicts,
  onJumpDay,
}: {
  conflicts: Conflict[]
  onJumpDay?: (dayIndex: number) => void
}) {
  const setConflictCheck = useUiStore(s => s.setConflictCheck)
  const openDrawer = useUiStore(s => s.openDrawer)
  if (conflicts.length === 0) return null
  const jump = (conflict: Conflict) => {
    if (conflict.dayIndex != null && onJumpDay) onJumpDay(conflict.dayIndex)
    else openDrawer('conflict')
  }
  return (
    <div className="msg-ai conflict-check" role="status">
      <span className="avatar conflict-avatar">
        <Icon name="warn" />
      </span>
      <div className="cc-card">
        <div className="cc-head">
          本次体检 · {conflicts.length} 条
          <button type="button" className="cc-close" onClick={() => setConflictCheck(null)}>
            收起
          </button>
        </div>
        <ul className="cc-list">
          {conflicts.map((conflict, index) => (
            <li key={conflict.id || `${conflict.type}-${index}`} className={`cc-item sev-${conflict.severity}`}>
              <div className="cc-line">
                <span className={`cc-type ${conflict.severity}`}>
                  {conflictTypeLabel[conflict.type] || conflict.type}
                </span>
                <span className="cc-day">
                  {conflict.dayIndex != null ? `Day ${conflict.dayIndex}` : '全程'}
                </span>
              </div>
              <div className="cc-msg">{conflict.message}</div>
              {conflict.suggestedFix && <div className="cc-fix">建议：{conflict.suggestedFix}</div>}
              <div className="cc-actions">
                <button type="button" className="cc-action" onClick={() => jump(conflict)}>
                  去修复
                </button>
                <button
                  type="button"
                  className="cc-action muted"
                  onClick={() => setConflictCheck(conflicts.filter((_, i) => i !== index))}
                >
                  忽略这条
                </button>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}
