import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { useUiStore } from '../stores/uiStore'
import { useSpeechRecognition } from '../lib/speech'
import { useMediaQuery } from '../lib/useMediaQuery'
import { toast } from '../lib/toast'
import { useTripStore } from '../stores/tripStore'
import { useAppStore } from '../stores/appStore'
import { Icon } from '../lib/icons'
import { resolveSendBlockReason } from '../lib/failureCopy'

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
  const echoRef = useRef<HTMLDivElement>(null)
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
  const tripId = useTripStore(s => s.tripId)
  const derived = useTripStore(s => s.derived)
  const clientFlags = useAppStore(s => s.clientConfig?.flags)
  const narrow = useMediaQuery('(max-width: 420px)')
  // 320px 下 23 字占位会折三行并截断：窄屏换短文案（M22）
  const shownPlaceholder =
    narrow && placeholder.includes('对整个行程说话') ? '说点什么，或点「改这里」…' : placeholder
  // 首次使用给一次「发送是哪个按钮」的可见提示，之后不再打扰（M24）
  const [showSendHint, setShowSendHint] = useState(() => {
    try {
      return localStorage.getItem('tp:sendHintSeen') !== '1'
    } catch {
      return false
    }
  })
  const dismissSendHint = () => {
    if (!showSendHint) return
    setShowSendHint(false)
    try {
      localStorage.setItem('tp:sendHintSeen', '1')
    } catch {
      /* ignore */
    }
  }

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
    // F10：语音 interim 回显在覆盖层里，textarea 自身 value 尚未包含它，取两者较高
    const echoH = echoRef.current ? echoRef.current.scrollHeight : 0
    ta.style.height = Math.min(Math.max(ta.scrollHeight, echoH), max) + 'px'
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
  }, [text, pasteMode, speech.interim])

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
    // F3：按钮不置灰，点下去把「为什么现在不能发」说成人话
    const blockReason = resolveSendBlockReason({ text: value, sending, readonly, tripId })
    if (blockReason) {
      toast(blockReason, 'info')
      taRef.current?.focus()
      return
    }
    if (value.startsWith('/')) {
      const handled = onSlash(value.split(/\s+/)[0].toLowerCase())
      if (handled) {
        setText('')
        window.setTimeout(grow, 0)
        return
      }
    }
    lastSentRef.current = value
    dismissSendHint()
    setText('')
    window.setTimeout(grow, 0)
    onSend(value)
    if (pasteMode) setPasteMode(false)
  }

  // F5：入口是按钮，不是让用户打字；先把校验器结果摊开，再把问题交给 agent
  const checkHardEdges = () => {
    if (sending) {
      toast('正在生成中，先等这一轮结束', 'info')
      return
    }
    const conflicts = derived?.conflicts || []
    useUiStore.getState().setConflictCheck(conflicts)
    const summary = conflicts
      .slice(0, 8)
      .map(
        conflict =>
          `[${conflict.severity === 'error' ? '错误' : '警告'}] ${
            conflict.dayIndex != null ? `Day ${conflict.dayIndex}` : '全程'
          } · ${conflict.message}`,
      )
      .join('\n')
    const content = summary
      ? `帮我检查这份行程有没有硬伤。校验器目前发现：\n${summary}\n请按天说明影响和修复建议，不要直接改行程。`
      : '帮我检查这份行程有没有硬伤，按天说明影响并给修复建议，不要直接改行程。'
    onSend(content)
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
      {clientFlags?.conflictCheck !== false && (
        <div className="composer-quickbar">
          <button type="button" className="quick-chip" onClick={checkHardEdges} disabled={sending}>
            <Icon name="warn" /> 检查硬伤
            {derived?.conflicts?.length ? <span className="quick-chip-count num">{derived.conflicts.length}</span> : null}
          </button>
        </div>
      )}
      <div className={`composer${sending ? ' disabled' : ''}${pasteMode ? ' paste-mode' : ''}`}>
        <div className="composer-input-wrap">
          <textarea
            ref={taRef}
            className={speech.interim ? 'echoing' : undefined}
            rows={pasteMode ? 6 : 1}
            value={text}
            placeholder={speech.interim ? '' : shownPlaceholder}
            disabled={sending}
            onChange={e => setText(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                submit()
              }
            }}
          />
          {speech.interim && (
            <div className="composer-echo" ref={echoRef} aria-hidden="true">
              {text}
              {text && (/[。！？!?，,]$/.test(text) ? '' : ' ')}
              <span className="composer-interim">{speech.interim}</span>
            </div>
          )}
        </div>
        {speech.interim && (
          <span className="sr-only" role="status" aria-live="polite">
            正在识别：{speech.interim}
          </span>
        )}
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
          {/* V4：发送 ↔ 停止 cross-fade，两个图标都留在 DOM 里 */}
          <span className="send-icon-stack" aria-hidden="true">
            <span className={`send-icon${sending ? '' : ' on'}`}>
              <Icon name="send" />
            </span>
            <span className={`send-icon${sending ? ' on' : ''}`}>
              <Icon name="stop" />
            </span>
          </span>
        </button>
      </div>
      {showSendHint && !sending && (
        <div className="composer-send-hint">
          点右侧蓝色按钮发送（第一次提示，之后不再出现）
        </div>
      )}
      {speech.error && (
        <div className="speech-error" role="alert">
          <Icon name="xCircle" />
          <span>
            {speech.error}
            {text.trim() ? '（已保留识别内容）' : ''}
          </span>
          <button type="button" className="btn btn-sm" onClick={toggleMic}>
            重试
          </button>
          <button type="button" className="icon-btn sm" aria-label="关闭语音提示" onClick={() => speech.setError(null)}>
            <Icon name="x" />
          </button>
        </div>
      )}
      {sending && (
        <div className="composer-sending-note" role="status">
          正在生成中 · 点右侧方块可停止，停止后可继续补充指令
        </div>
      )}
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
