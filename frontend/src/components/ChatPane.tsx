import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AskUserAnswer } from '../types'
import { useTripStore } from '../stores/tripStore'
import { useUiStore } from '../stores/uiStore'
import { buildChatItems, type ChatQaStubItem } from './chatModel'
import {
  AskCard,
  AssistantMessage,
  Assumptions,
  DayCard,
  FinalCard,
  GuideStatusRow,
  ReadyCard,
  SystemNoteGroup,
  ThinkingNote,
  ToolGroup,
  UserMessage,
} from './messages'
import { Composer, type ComposerHandle } from './Composer'
import { Icon } from '../lib/icons'
import { toast } from '../lib/toast'
import { Markdown } from '../lib/markdown'
import { SubagentView } from './SubagentView'
import { RoutePreviewCard } from './RoutePreviewCard'

/** qa 回合在对话栏的存根（docs/07 §8）：一行摘要，点击跳 stop 详情·问答段并高亮该条。 */
function QaStub({ item, onOpen }: { item: ChatQaStubItem; onOpen: () => void }) {
  return (
    <div className="msg-ai qa-stub-row">
      <span className="avatar">
        <Icon name="chat" />
      </span>
      <button className="qa-stub" type="button" onClick={onOpen} title="查看完整回答">
        <span className="qa-stub-title">
          💬 {item.stopLabel} · {item.question.length > 18 ? item.question.slice(0, 18) + '…' : item.question}
        </span>
        {item.snippet && <span className="qa-stub-snippet">{item.snippet}</span>}
        <span className="qa-stub-more">
          查看 <Icon name="chevronRight" />
        </span>
      </button>
    </div>
  )
}

interface Props {
  composerRef: React.MutableRefObject<ComposerHandle | null>
  onSend: (text: string) => void
  onAskAnswer: (askId: string | null, answers: AskUserAnswer[], freeText: string | null) => void
  onSlash: (command: string) => boolean
  /** 当天行程卡：确认 / 继续修改 / 让 agent 处理冲突（progressive-plan 04 §3） */
  onConfirmDay?: (dayIndex: number, advance: boolean) => void
  onEditDay?: (dayIndex: number) => void
  onAgentFix?: (dayIndex: number) => void
  onJumpDay?: (dayIndex: number) => void
  onShare?: () => void
  /** 攻略抓取失败时的「粘贴正文」入口（03 §8） */
  onPaste?: (url?: string) => void
  /** 只渲染线程，不渲染输入区（桌面「行程书」模式把输入统一放在底部指令栏） */
  threadOnly?: boolean
}

export function ChatPane({
  composerRef,
  onSend,
  onAskAnswer,
  onSlash,
  onConfirmDay,
  onEditDay,
  onAgentFix,
  onJumpDay,
  onShare,
  onPaste,
  threadOnly = false,
}: Props) {
  const events = useTripStore(s => s.events)
  const trip = useTripStore(s => s.trip)
  const sending = useTripStore(s => s.sending)
  const sendError = useTripStore(s => s.sendError)
  const readonly = useTripStore(s => s.readonly)
  const stopped = useTripStore(s => s.stopped)
  const streaming = useTripStore(s => s.streaming)
  const derived = useTripStore(s => s.derived)
  const openDrawer = useUiStore(s => s.openDrawer)
  const scrollRef = useRef<HTMLDivElement>(null)
  const lastLenRef = useRef(0)
  const initialScrollDone = useRef(false)
  const [newCount, setNewCount] = useState(0)
  const [elapsed, setElapsed] = useState(0)
  const items = useMemo(() => buildChatItems(events), [events])
  const hasReady = items.some(item => item.kind === 'assistant' && item.card === 'ready')
  // 同一天多次修改 = 同一张卡原位更新，历史卡置灰（04 §3）
  const latestDayCard = useMemo(() => {
    const last = new Map<number, number>()
    for (const item of items) {
      if (item.kind === 'day-card') last.set(item.dayIndex, item.seq)
    }
    return last
  }, [items])

  // 只有用户本来就在底部时才跟随新消息；否则保留阅读位置并显示浮标（H6）
  useLayoutEffect(() => {
    const host = scrollRef.current
    if (!host) return
    if (items.length === 0) initialScrollDone.current = false
    const delta = items.length - lastLenRef.current
    const initial = !initialScrollDone.current && items.length > 0
    lastLenRef.current = items.length
    const nearBottom = host.scrollHeight - host.scrollTop - host.clientHeight <= 80
    if (initial) {
      // 首屏 / 重新进入：直接落到底，不受后续一次渲染取消 timeout 的影响
      host.scrollTop = host.scrollHeight
      initialScrollDone.current = true
      setNewCount(0)
      return
    }
    if (nearBottom) {
      setNewCount(0)
      const id = window.setTimeout(() => {
        host.scrollTop = host.scrollHeight
      }, 30)
      return () => window.clearTimeout(id)
    }
    if (delta > 0) setNewCount(count => count + delta)
  }, [items.length, sending, streaming?.text.length])

  // 长任务不能只有一行静态文案：显示「正在做什么 + 已用时」（H19）
  useEffect(() => {
    if (!sending) {
      setElapsed(0)
      return
    }
    const startedAt = Date.now()
    setElapsed(0)
    const id = window.setInterval(() => setElapsed(Math.floor((Date.now() - startedAt) / 1000)), 1000)
    return () => window.clearInterval(id)
  }, [sending])

  const currentStep = useMemo(() => {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const entry = items[index]
      if (entry.kind !== 'tool-group') continue
      const running = entry.items.find(item => !item.result) || entry.items[entry.items.length - 1]
      if (running?.call?.summary) return running.call.summary
    }
    return null
  }, [items])

  const scrollToBottom = () => {
    const host = scrollRef.current
    if (!host) return
    host.scrollTo({ top: host.scrollHeight, behavior: 'smooth' })
    setNewCount(0)
  }

  useEffect(() => {
    if (sendError) toast(`发送失败：${sendError}`, 'xCircle')
  }, [sendError])

  const activeSubagentId = useUiStore(s => s.activeSubagentId)
  const closeSubagent = useUiStore(s => s.closeSubagent)

  // 子 Agent 独立视图：整个对话区切换，没有 Composer（子 Agent 只读、不支持对话）
  if (activeSubagentId) {
    return (
      <section className="chat-pane subagent-pane" aria-label="子 Agent 运行详情">
        <SubagentView runKey={activeSubagentId} onBack={closeSubagent} />
      </section>
    )
  }

  return (
    <section className={`chat-pane${threadOnly ? ' thread-only' : ''}`} id="chat-pane" aria-label="对话区">
      <div className="chat-scroll-wrap">
      <div
        className="chat-scroll"
        id="chat-scroll"
        ref={scrollRef}
        onScroll={event => {
          const host = event.currentTarget
          if (host.scrollHeight - host.scrollTop - host.clientHeight <= 80) setNewCount(0)
        }}
      >
        {items.length === 0 && !sending && !trip?.days.length && (
          <div className="chat-empty">
            <span className="ce-logo">
              <Icon name="logo" />
            </span>
            <h2>把一次旅行，聊成一份行程</h2>
            <p>
              说目的地、时间和偏好，我会用高德检索地点、算清路程，写成一份可在地图上改的行程文档。
            </p>
            <p>
              对话、地图、行程卡片三向联动：点卡片在地图上定位，点地图标记看详情，点卡片上的「改这里」对着这句话改行程。
            </p>
            <div className="ce-suggestions">
              {[
                '马上五一了，我想去新疆旅游，给个推荐路线',
                '端午想找个周末去安吉自驾，别太赶',
                '带爸妈去大理 5 天，节奏慢一点',
              ].map(s => (
                <button
                  key={s}
                  type="button"
                  onClick={() => {
                    composerRef.current?.setText(s)
                    composerRef.current?.focus()
                  }}
                >
                  {s}
                </button>
              ))}
            </div>
            <div className="ce-actions">
              <button
                className="btn btn-sm"
                type="button"
                onClick={() => useUiStore.getState().openGuideLinks()}
              >
                <Icon name="quote" /> 有攻略链接？连需求一起发
              </button>
              <button className="btn btn-sm" type="button" onClick={() => openDrawer('booking')}>
                <Icon name="calendar" /> 查看预订提醒
              </button>
            </div>
          </div>
        )}

        {items.map((item, index) => {
          if (item.kind === 'system' && index > 0 && items[index - 1].kind === 'system') return null
          if (item.kind === 'user') {
            if (item.origin === 'system') {
              return (
                <div className="system-turn-row" key={`sys-turn-${item.event.seq}`} role="status">
                  <Icon name="sparkle" />
                  <span>系统 · {item.text}</span>
                </div>
              )
            }
            return <UserMessage item={item} key={`u-${item.event.seq}`} />
          }
          if (item.kind === 'assistant') return <AssistantMessage item={item} key={`a-${item.event.seq}`} />
          if (item.kind === 'qa-stub')
            return (
              <QaStub
                key={item.key}
                item={item}
                onOpen={() =>
                  useUiStore.getState().openStopDetail(item.stopId, { tab: 'qa', scrollToSeq: item.seq })
                }
              />
            )
          if (item.kind === 'tool-group') return <ToolGroup group={item} key={item.key} />
          if (item.kind === 'ask')
            return (
              <AskCard
                key={`ask-${item.key}`}
                ask={item.ask}
                answer={item.answer}
                readonly={readonly}
                onAnswer={onAskAnswer}
              />
            )
          if (item.kind === 'thinking') return <ThinkingNote key={item.key} text={item.text} />
          if (item.kind === 'system') {
            // 连续多条系统提示折成一组（04 §6）
            const grouped = [item]
            let cursor = index + 1
            while (cursor < items.length && items[cursor].kind === 'system') {
              grouped.push(items[cursor] as typeof item)
              cursor += 1
            }
            return (
              <SystemNoteGroup
                key={item.key}
                items={grouped.map(entry => ({ key: entry.key, text: entry.text, at: entry.at, variant: entry.variant }))}
              />
            )
          }
          if (item.kind === 'guide') {
            return <GuideStatusRow key={item.key} payload={item.payload} onPaste={url => onPaste?.(url)} />
          }
          if (item.kind === 'route-preview') {
            return <RoutePreviewCard key={item.key} preview={item.preview} />
          }
          if (item.kind === 'day-card') {
            return (
              <DayCard
                key={item.key}
                dayIndex={item.dayIndex}
                superseded={latestDayCard.get(item.dayIndex) !== item.seq}
                onConfirm={(dayIndex, advance) => onConfirmDay?.(dayIndex, advance)}
                onEdit={dayIndex => onEditDay?.(dayIndex)}
                onAgentFix={dayIndex => onAgentFix?.(dayIndex)}
                onJump={dayIndex => onJumpDay?.(dayIndex)}
              />
            )
          }
          return null
        })}

        {trip &&
          trip.planFlow !== 'progressive' &&
          trip.days.length > 0 &&
          trip.days.every(day => (day.status || 'confirmed') === 'confirmed') &&
          derived &&
          !hasReady && (
          <div className="msg-ai saved-trip-intro">
            <span className="avatar"><Icon name="sparkle" /></span>
            <div style={{ minWidth: 0, flex: 1 }}>
              {items.length === 0 && (
                <Markdown>
                  {`这份 **${trip.title || '行程'}** 已保存在服务端。点任意卡片上的「改这里」，或直接告诉我想怎么改。`}
                </Markdown>
              )}
              <ReadyCard trip={trip} derived={derived} onBooking={() => openDrawer('booking')} />
              <Assumptions items={trip.constraints.assumptions || []} />
            </div>
          </div>
        )}

        {streaming?.text && (
          <div className="msg-ai streaming-msg">
            <span className="avatar">
              <Icon name="sparkle" />
            </span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <Markdown streaming>{streaming.text}</Markdown>
            </div>
          </div>
        )}
        {stopped && !sending && (
          <div className="system-turn-row" role="status">
            <Icon name="stop" />
            <span>已停止生成 · 可以继续补充指令</span>
          </div>
        )}
        {sending && !streaming?.text && (
          <div className="msg-ai typing-row">
            <span className="avatar">
              <Icon name="sparkle" />
            </span>
            <div className="typing">
              <span className="spinner spinner-sm" />
              <span>
                {currentStep || 'Trace 正在检索与重排…'}
                {elapsed > 0 ? ` · 已用 ${elapsed}s` : ''}
              </span>
            </div>
          </div>
        )}
        {trip && trip.days.length > 0 && trip.status === 'complete' && derived && (
          <FinalCard onBooking={() => openDrawer('booking')} onShare={() => onShare?.()} />
        )}
        {trip && !trip.days.length && items.length === 0 && <div style={{ height: 1 }} />}
      </div>
      {newCount > 0 && (
        <button type="button" className="chat-new-pill" onClick={scrollToBottom}>
          {newCount} 条新消息 ↓
        </button>
      )}
      </div>
      {!threadOnly && <Composer ref={composerRef} onSend={onSend} onSlash={onSlash} />}
    </section>
  )
}
