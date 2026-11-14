import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { useUiStore } from '../stores/uiStore'
import { useSpeechRecognition } from '../lib/speech'
import { toast } from '../lib/toast'
import { useTripStore } from '../stores/tripStore'
import { Icon } from '../lib/icons'

export interface ComposerHandle {
  focus: () => void
  setText: (text: string) => void
}

interface Props {
  onSend: (text: string) => void
  onSlash: (command: string) => boolean
}

export const Composer = forwardRef<ComposerHandle | null, Props>(function Composer({ onSend, onSlash }, ref) {
  const [text, setText] = useState('')
  const taRef = useRef<HTMLTextAreaElement>(null)
  const lastSentRef = useRef<string | null>(null)
  const chips = useUiStore(s => s.composerContext)
  const pasteMode = useUiStore(s => s.pasteMode)
  const setPasteMode = useUiStore(s => s.setPasteMode)
  const removeChip = useUiStore(s => s.removeContextTag)
  const openGuideLinks = useUiStore(s => s.openGuideLinks)
  const placeholder = useUiStore(s => s.composerPlaceholder)
  const focusNonce = useUiStore(s => s.composerFocusNonce)
  const sending = useTripStore(s => s.sending)
  const sendError = useTripStore(s => s.sendError)
  const stop = useTripStore(s => s.stop)
  const readonly = useTripStore(s => s.readonly)

  const speech = useSpeechRecognition({
    onFinal: chunk => {
      setText(prev => (prev ? `${prev}${/[。！？!?，,]$/.test(prev) ? '' : ' '}` : '') + chunk)
    },
  })

  const toggleMic = () => {
    if (!speech.supported) {
      toast('当前环境不支持语音，直接输入也一样', 'info')
      return
    }
    if (speech.listening) speech.stop()
    else speech.start()
  }

  const grow = () => {
    const ta = taRef.current
    if (!ta) return
    ta.style.height = 'auto'
    const max = pasteMode ? 320 : 140
    ta.style.height = Math.min(ta.scrollHeight, max) + 'px'
  }

  useImperativeHandle(ref, () => ({
    focus: () => taRef.current?.focus(),
    setText: (v: string) => {
      setText(v)
      window.setTimeout(grow, 0)
    },
  }))

  useEffect(() => {
    if (focusNonce > 0) {
      window.setTimeout(() => taRef.current?.focus(), 20)
    }
  }, [focusNonce])

  useEffect(() => {
    grow()
  }, [text, pasteMode])

  // 发送失败时把刚清空的内容回填，避免长指令丢失（审计 HIGH）
  useEffect(() => {
    if (sendError && lastSentRef.current) {
      setText(lastSentRef.current)
      lastSentRef.current = null
      window.setTimeout(grow, 0)
    }
  }, [sendError])

  if (readonly) {
    return (
      <div className="composer-wrap readonly-note">
        <Icon name="eye" /> 只读分享视图 · 对话与编辑入口已隐藏
      </div>
    )
  }

  const submit = () => {
    const value = text.trim()
    if (!value || sending) return
    if (value.startsWith('/')) {
      const handled = onSlash(value.split(/\s+/)[0].toLowerCase())
      if (handled) {
        setText('')
        window.setTimeout(grow, 0)
        return
      }
    }
    lastSentRef.current = value
    setText('')
    window.setTimeout(grow, 0)
    onSend(value)
    if (pasteMode) setPasteMode(false)
  }

  return (
    <div className="composer-wrap">
      <div className="ctx-chips-bar" aria-label="上下文标签">
        {chips.map((c, i) => (
          <span className="ctx-chip-input" key={`${c.kind}-${c.id || c.label}-${i}`}>
            <Icon name="pin" /> @{c.label}
            <button type="button" aria-label={`移除上下文标签 ${c.label}`} onClick={() => removeChip(i)}>
              <Icon name="x" className="chip-x" />
            </button>
          </span>
        ))}
      </div>
      {pasteMode && (
        <div className="paste-mode-bar">
          <Icon name="download" /> 粘贴正文模式
          <button type="button" className="paste-mode-exit" onClick={() => setPasteMode(false)}>
            <Icon name="x" /> 退出
          </button>
        </div>
      )}
      <div className={`composer${sending ? ' disabled' : ''}${pasteMode ? ' paste-mode' : ''}`}>
        <textarea
          ref={taRef}
          rows={pasteMode ? 6 : 1}
          value={text}
          placeholder={placeholder}
          disabled={sending}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              submit()
            }
          }}
        />
        <button
          className={`composer-mic${speech.listening ? ' listening' : ''}`}
          type="button"
          aria-label={speech.listening ? '停止语音输入' : '语音输入'}
          title={speech.listening ? '停止语音输入' : '语音输入'}
          onClick={toggleMic}
        >
          <Icon name="mic" />
        </button>
        <button
          className={`send-btn${sending ? ' stop' : ''}`}
          type="button"
          aria-label={sending ? '停止生成' : '发送'}
          title={sending ? '停止生成' : '发送'}
          onClick={() => (sending ? stop() : submit())}
        >
          <Icon name={sending ? 'stop' : 'send'} />
        </button>
      </div>
      <div className="composer-hint">
        <button type="button" className="composer-guide-link" onClick={openGuideLinks}>
          <Icon name="quote" /> 需求 + 攻略
        </button>
        <span>
          <kbd>Enter</kbd> 发送 · <kbd>Shift+Enter</kbd> 换行
        </span>
        <span className="slash-cmd" data-cmd="/replan" onClick={() => onSlash('/replan')}>
          /replan
        </span>
        <span className="slash-cmd" data-cmd="/booking" onClick={() => onSlash('/booking')}>
          /booking
        </span>
        {/* /conflicts 与 /history 不在这里列：顶栏冲突徽标与版本历史抽屉已是它们的可见入口，
            挤在 380px 的对话栏里会把整行挤成两行小字。 */}
      </div>
    </div>
  )
})
