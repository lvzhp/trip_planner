import { useEffect } from 'react'
import type { ReactNode } from 'react'
import { Icon } from '../lib/icons'

/**
 * 桌面「行程书」模式的对话抽屉：盖住右侧地图，不改变全局布局。
 * 输入统一在底部指令栏，这里只放线程。
 */
export function ChatDrawer({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  return (
    <aside className="chat-drawer" role="dialog" aria-modal="false" aria-label="与 Trace 的对话">
      <div className="chat-drawer-head">
        <span className="chat-drawer-title">
          <Icon name="chat" />
          与 Trace 的对话
        </span>
        <button className="icon-btn" type="button" aria-label="关闭对话并回到地图" title="关闭（Esc）" onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      <div className="chat-drawer-body">{children}</div>
      <div className="chat-drawer-foot">
        <Icon name="info" />
        输入在底部指令栏 · 关闭后回到地图
      </div>
    </aside>
  )
}
