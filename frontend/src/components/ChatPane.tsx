import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AskUserAnswer } from '../types'
import { useTripStore } from '../stores/tripStore'
import { useUiStore } from '../stores/uiStore'
import { useAppStore } from '../stores/appStore'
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
import { Markdown, StreamingMarkdown } from '../lib/markdown'
import { SubagentView } from './SubagentView'
import { RoutePreviewCard } from './RoutePreviewCard'
import { AgentStatus, type AgentPhase } from './AgentStatus'
import { EmptyState } from './EmptyState'
import { ConflictCheckCard } from './ConflictCheckCard'
import { TurnChangeBar } from './TurnChangeBar'
import { PendingPatchCard } from './PendingPatchCard'
import { failureCopy } from '../lib/failureCopy'
import { readReplayTarget } from '../lib/replay'
import { prefersReducedMotion } from '../lib/useMediaQuery'
import { api } from '../api/client'
import { toast } from '../lib/toast'
import { useLocation } from 'react-router-dom'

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
  const tripId = useTripStore(s => s.tripId)
  const sending = useTripStore(s => s.sending)
  const sendError = useTripStore(s => s.sendError)
  const readonly = useTripStore(s => s.readonly)
  const stopped = useTripStore(s => s.stopped)
  const streaming = useTripStore(s => s.streaming)
  const derived = useTripStore(s => s.derived)
  const changesTurnId = useTripStore(s => s.changesTurnId)
  const openDrawer = useUiStore(s => s.openDrawer)
  const conflictCheck = useUiStore(s => s.conflictCheck)
  const clientCopy = useAppStore(s => s.clientConfig?.copy)
  const clientFlags = useAppStore(s => s.clientConfig?.flags)
  const clientTimings = useAppStore(s => s.clientConfig?.timings)
  const location = useLocation()
  const scrollRef = useRef<HTMLDivElement>(null)
  const failureRef = useRef<HTMLDivElement>(null)
  const lastLenRef = useRef(0)
  const initialScrollDone = useRef(false)
  const [newCount, setNewCount] = useState(0)
  const [elapsed, setElapsed] = useState(0)
  // V1：回合正常收口时短暂显示一次勾号，随后让位给真实消息
  const [justDone, setJustDone] = useState(false)
  const prevSending = useRef(sending)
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

  // F11：带 ?turn=&seq= 打开时，定位到该回合并闪一下
  const replay = useMemo(() => readReplayTarget(location.search), [location.search])
  const replayDone = useRef<string | null>(null)
  useEffect(() => {
    if (!replay || items.length === 0) return
    if (replayDone.current === location.search) return
    let targetSeq = replay.seq
    if (replay.turnId) {
      const turnEvents = events.filter(event => event.turnId === replay.turnId)
      if (turnEvents.length && (targetSeq == null || !turnEvents.some(event => event.seq === targetSeq))) {
        targetSeq = turnEvents[0].seq
      }
    }
    if (targetSeq == null) return
    const timer = window.setTimeout(() => {
      replayDone.current = location.search
      const host = scrollRef.current
      if (!host) return
      const nodes = Array.from(host.querySelectorAll<HTMLElement>('[data-seq]'))
      let best: HTMLElement | null = null
      for (const node of nodes) {
        const seq = Number(node.dataset.seq)
        if (Number.isFinite(seq) && seq <= targetSeq!) best = node
      }
      if (!best) return
      best.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
      best.classList.add('replay-hit')
      window.setTimeout(() => best?.classList.remove('replay-hit'), 2200)
    }, 250)
    return () => window.clearTimeout(timer)
  }, [replay, items.length, events, location.search])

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

  useEffect(() => {
    const wasSending = prevSending.current
    prevSending.current = sending
    if (!wasSending || sending || sendError || stopped) return
    setJustDone(true)
    // V1：done 态勾号 0.2s 淡入后消失
    const id = window.setTimeout(() => setJustDone(false), clientTimings?.doneFlashMs ?? 200)
    return () => window.clearTimeout(id)
  }, [sending, sendError, stopped, clientTimings?.doneFlashMs])

  const currentStep = useMemo(() => {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const entry = items[index]
      if (entry.kind !== 'tool-group') continue
      // 只认「还没返回」的工具；都返回了就回到模型思考态，不要停在旧的进行时文案上
      const running = entry.items.find(item => !item.result)
      if (running?.call?.summary) return running.call.summary
    }
    return null
  }, [items])

  // V3：阶段只按「有无工具 / 有无正文」切换，文案跟着当前工具走
  const agentPhase: AgentPhase = streaming?.text
    ? 'writing'
    : currentStep
      ? 'tooling'
      : 'thinking'
  const agentLabel = streaming?.text
    ? clientCopy?.writingLabel || '正在写…'
    : currentStep || clientCopy?.thinkingLabel || '正在理解需求…'
  const sendFailure = sendError ? failureCopy(sendError) : null
  // F4-v2：续写要落在被中断的那个 turn 上
  const lastTurnId = useMemo(() => {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index].turnId) return events[index].turnId as string
    }
    return null
  }, [events])
  // F3：停止事件已落进事件流时，不再显示本地临时行（避免两条重复）
  const hasStoppedEvent = useMemo(
    () => items.some(item => item.kind === 'system' && item.variant === 'stopped'),
    [items],
  )
  const continueStopped = () => {
    if (lastTurnId) {
      void useTripStore.getState().resume(lastTurnId)
      return
    }
    onSend('继续上次被中断的内容，从断点接着写，不要重复已经生成的部分。')
  }

  // F6-v1：聚合同一回合的所有 plan_patch，而不是只看最后一个
  const turnChanges = useMemo(() => {
    if (!changesTurnId) return null
    const patches = events.filter(
      event => event.type === 'plan_patch' && event.turnId === changesTurnId,
    )
    if (patches.length === 0) return null
    let ops = 0
    const days = new Set<number>()
    let startVersion: number | null = null
    for (const event of patches) {
      const payload: any = event.payload || {}
      ops += Array.isArray(payload.ops)
        ? payload.ops.length
        : Array.isArray(payload.diff)
          ? payload.diff.length
          : 0
      for (const day of payload.changed?.dayIndexes || []) days.add(Number(day))
      for (const entry of payload.diff || []) {
        if (entry?.dayIndex != null) days.add(Number(entry.dayIndex))
      }
      if (startVersion == null && typeof payload.version === 'number') {
        startVersion = payload.version - 1
      }
    }
    return { turnId: changesTurnId, ops, days: days.size, startVersion: startVersion as number | null }
  }, [events, changesTurnId])

  // F6-v2：挂起的破坏性变更——确认前不会出现在 trip 里
  const pendingPatch = useMemo(() => {
    const cancelled = new Set<string>()
    const resolved = new Set<string>()
    for (const event of events) {
      const payload: any = event.payload || {}
      const pendingId = String(payload.pendingId ?? payload.pending_id ?? '')
      if (!pendingId) continue
      if (event.type === 'pending_patch_cancelled') cancelled.add(pendingId)
      if (event.type === 'plan_patch') resolved.add(pendingId)
    }
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event.type !== 'pending_patch') continue
      const payload: any = event.payload || {}
      const pendingId = String(payload.pendingId ?? payload.pending_id ?? '')
      if (!pendingId || cancelled.has(pendingId) || resolved.has(pendingId)) continue
      return payload
    }
    return null
  }, [events])
  const [pendingBusy, setPendingBusy] = useState(false)
  const resolvePending = async (action: 'confirm' | 'cancel') => {
    if (!pendingPatch || !tripId || pendingBusy) return
    const pendingId = String(pendingPatch.pendingId ?? pendingPatch.pending_id ?? '')
    if (!pendingId) return
    setPendingBusy(true)
    try {
      if (action === 'confirm') {
        const detail = await api.confirmPendingPatch(tripId, pendingId)
        useTripStore.setState({
          trip: detail.trip,
          derived: detail.derived,
          events: detail.events,
          lastSeq: detail.lastSeq,
        })
        useTripStore.getState().clearDiff()
        toast('破坏性变更已执行')
      } else {
        const response = await api.cancelPendingPatch(tripId, pendingId)
        if (response.event) useTripStore.getState().applyEvent(response.event)
        toast('已取消这次变更')
      }
    } catch (err) {
      toast(failureCopy(err).title, 'xCircle')
    } finally {
      setPendingBusy(false)
    }
  }

  const acceptTurnChanges = () => useTripStore.getState().clearDiff()
  const undoTurnChanges = async () => {
    if (!turnChanges || !tripId || turnChanges.startVersion == null || turnChanges.startVersion < 1) return
    try {
      const detail = await api.restore(tripId, turnChanges.startVersion)
      useTripStore.setState({
        trip: detail.trip,
        derived: detail.derived,
        events: detail.events,
        lastSeq: detail.lastSeq,
      })
      useTripStore.getState().clearDiff()
      toast(`已撤销本回合，回到 v${turnChanges.startVersion}`)
    } catch (err) {
      toast(failureCopy(err).title, 'xCircle')
    }
  }

  const scrollToBottom = () => {
    const host = scrollRef.current
    if (!host) return
    host.scrollTo({ top: host.scrollHeight, behavior: 'smooth' })
    setNewCount(0)
  }

  // F3：失败不只是 toast。等 sending 收口、卡片真正挂载后再滚到它，让三句式可见
  useEffect(() => {
    if (!sendError || sending) return
    const id = window.requestAnimationFrame(() => {
      failureRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
    return () => window.cancelAnimationFrame(id)
  }, [sendError, sending])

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
          <EmptyState
            className="chat-empty"
            illustration={
              <span className="ce-logo">
                <Icon name="logo" />
              </span>
            }
            title={clientCopy?.emptyChatTitle || '把一次旅行，聊成一份行程'}
            sub={clientCopy?.emptyChatSub || '说目的地和时间，我会查地点、排天数、画路线。'}
            action={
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
            }
            extra={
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
            }
          />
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
          if (item.kind === 'system' && item.variant === 'stopped') {
            // F3：停止事件已落进事件流（刷新/回放都在）；动作按钮挂在同一条上
            return (
              <div className="system-turn-row stopped-row" key={item.key} role="status">
                <Icon name="stop" />
                <span>{item.text}</span>
                <button type="button" className="system-turn-action" onClick={continueStopped}>
                  继续
                </button>
                <button
                  type="button"
                  className="system-turn-action"
                  onClick={() => onSend('请重新生成上一条回复，不要沿用上次被中断的版本。')}
                >
                  重新生成
                </button>
              </div>
            )
          }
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

        {sending && (
          <div className="msg-ai typing-row">
            <span className="avatar">
              <Icon name="sparkle" />
            </span>
            <AgentStatus
              phase={agentPhase}
              label={agentLabel}
              elapsed={elapsed}
              hintAfter={Math.round((clientTimings?.agentHintAfterMs ?? 20000) / 1000)}
            />
          </div>
        )}
        {streaming?.text && (
          <div className="msg-ai streaming-msg">
            <span className="avatar">
              <Icon name="sparkle" />
            </span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <StreamingMarkdown text={streaming.text} generation={streaming.gen} />
            </div>
          </div>
        )}
        {stopped && !sending && !hasStoppedEvent && (
          <div className="system-turn-row stopped-row" role="status">
            <Icon name="stop" />
            <span>已停止生成 · 已生成的内容已保留</span>
            <button type="button" className="system-turn-action" onClick={continueStopped}>
              继续
            </button>
            <button
              type="button"
              className="system-turn-action"
              onClick={() => onSend('请重新生成上一条回复，不要沿用上次被中断的版本。')}
            >
              重新生成
            </button>
          </div>
        )}
        {justDone && !sending && (
          <div className="msg-ai agent-done-row" role="status">
            <span className="avatar">
              <Icon name="checkCircle" />
            </span>
            <span className="agent-done">已完成</span>
          </div>
        )}
        {trip && trip.days.length > 0 && trip.status === 'complete' && derived && (
          <FinalCard onBooking={() => openDrawer('booking')} onShare={() => onShare?.()} />
        )}
        {pendingPatch && !sending && !readonly && (
          <PendingPatchCard
            reason={String(pendingPatch.reason || '破坏性变更')}
            summary={pendingPatch.summary ? String(pendingPatch.summary) : null}
            dayIndexes={(pendingPatch.dayIndexes || pendingPatch.day_indexes || []).map(Number)}
            busy={pendingBusy}
            onConfirm={() => void resolvePending('confirm')}
            onCancel={() => void resolvePending('cancel')}
          />
        )}
        {turnChanges && !sending && (
          <TurnChangeBar
            ops={turnChanges.ops}
            days={turnChanges.days}
            canUndo={turnChanges.startVersion != null && turnChanges.startVersion >= 1}
            onView={() => openDrawer('version')}
            onAccept={acceptTurnChanges}
            onUndo={() => void undoTurnChanges()}
          />
        )}
        {conflictCheck && conflictCheck.length > 0 && clientFlags?.conflictCheck !== false && (
          <ConflictCheckCard conflicts={conflictCheck} onJumpDay={onJumpDay} />
        )}
        {/* 失败是这一回合最新的结果，放在所有既有内容之后，滚到底就能看到 */}
        {sendFailure && !sending && (
          <div className="msg-ai failure-row" role="alert" ref={failureRef}>
            <span className="avatar failure-avatar">
              <Icon name="xCircle" />
            </span>
            <div className="failure-card">
              <div className="failure-title">{sendFailure.title}</div>
              <div className="failure-reason">{sendFailure.reason}</div>
              <div className="failure-next">{sendFailure.next}</div>
              {sendFailure.retained && (
                <div className="failure-retained">
                  <Icon name="checkCircle" />
                  <span>{sendFailure.retained}</span>
                </div>
              )}
              <button
                type="button"
                className="btn btn-sm failure-action"
                onClick={() => composerRef.current?.focus()}
              >
                回到输入框
              </button>
            </div>
          </div>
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
