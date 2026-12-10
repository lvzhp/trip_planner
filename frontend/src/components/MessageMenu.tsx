import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { copyText, toast } from '../lib/toast'
import { useUiStore } from '../stores/uiStore'

export interface MessageMenuState {
  x: number
  y: number
  /** 整段原文 */
  text: string
  /** 长按位置命中的那一句 */
  sentence: string
}

/** F7：消息长按菜单（复制这句 / 复制整段 / 引用 / 再问一次）；F11 追加回放链接。 */
export function MessageMenu({
  state,
  onClose,
  replayUrl,
  canQuote = true,
}: {
  state: MessageMenuState
  onClose: () => void
  /** 有 turnId/seq 的消息才给回放入口 */
  replayUrl?: string | null
  /** 只读分享页没有输入框，隐藏引用类动作 */
  canQuote?: boolean
}) {
  const addContextTag = useUiStore(s => s.addContextTag)
  const focusComposer = useUiStore(s => s.focusComposer)

  useEffect(() => {
    const close = () => onClose()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', close, true)
    }
  }, [onClose])

  const left = Math.max(8, Math.min(state.x, window.innerWidth - 196))
  const top = Math.max(8, Math.min(state.y + 8, window.innerHeight - 258))
  const quote = () => {
    addContextTag({ kind: 'quote', id: null, label: state.sentence.slice(0, 60) })
    focusComposer()
  }

  return createPortal(
    <div
      className="msg-menu"
      style={{ left, top }}
      role="menu"
      onPointerDown={event => event.stopPropagation()}
    >
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          void copyText(state.sentence, '已复制这句')
          onClose()
        }}
      >
        复制这句
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          void copyText(state.text, '已复制整段')
          onClose()
        }}
      >
        复制整段
      </button>
      {canQuote && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            quote()
            toast('已引用到输入框')
            onClose()
          }}
        >
          引用到输入框
        </button>
      )}
      {canQuote && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            quote()
            useUiStore.getState().setComposerPlaceholder('就这句再问一次…')
            onClose()
          }}
        >
          用这个再问一次
        </button>
      )}
      {replayUrl && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            void copyText(replayUrl, '回放链接已复制')
            onClose()
          }}
        >
          复制回放链接
        </button>
      )}
    </div>,
    document.body,
  )
}
