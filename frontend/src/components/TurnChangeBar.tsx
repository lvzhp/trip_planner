import { Icon } from '../lib/icons'

/**
 * F6-v1：一回合结束后的变更确认条。
 * 先确认「已经发生的写入」，不是把推荐内容自动写回行程。
 */
export function TurnChangeBar({
  ops,
  days,
  canUndo,
  onView,
  onAccept,
  onUndo,
}: {
  ops: number
  days: number
  canUndo: boolean
  onView: () => void
  onAccept: () => void
  onUndo: () => void
}) {
  return (
    <div className="turn-change-bar" role="status">
      <Icon name="history" />
      <span className="tcb-text">
        本回合改了 {days || 0} 天 · {ops} 处
      </span>
      <div className="tcb-actions">
        <button type="button" className="tcb-action" onClick={onView}>
          查看
        </button>
        <button type="button" className="tcb-action" onClick={onAccept}>
          全部接受
        </button>
        <button
          type="button"
          className="tcb-action danger"
          disabled={!canUndo}
          title={canUndo ? '恢复到本回合开始前的版本' : '这一回合没有可回退的快照'}
          onClick={onUndo}
        >
          撤销本回合
        </button>
      </div>
    </div>
  )
}
