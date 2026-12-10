import {
  memo,
  useEffect,
  useId,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import type {
  AskUser,
  AskUserAnswer,
  AskUserQuestion,
  ContextTag,
  Day,
  DayStatus,
  GuideFetchedPayload,
  SpotCandidate,
  Trip,
} from '../types'
import { actTypeMeta, channelMeta, conflictTypeLabel, Icon } from '../lib/icons'
import { dayBudget, fmtDate, fmtMoney } from '../lib/format'
import { DEPARTURE_CITIES } from '../lib/cities'
import { SUBAGENT_ROLE_LABELS, SUBAGENT_STATUS_LABELS, subagentKey } from '../lib/subagents'
import { RichMessage } from './RichMessage'
import { hasToolCard, ToolResultCard } from './toolCards'
import { MessageMenu, type MessageMenuState } from './MessageMenu'
import { SourceLink } from './SourceLink'
import { plainText, sentenceAtPoint } from '../lib/sentences'
import { buildReplayUrl } from '../lib/replay'
import { api } from '../api/client'
import { toast } from '../lib/toast'
import { prefersReducedMotion } from '../lib/useMediaQuery'
import { useTripStore } from '../stores/tripStore'
import { useUiStore } from '../stores/uiStore'
import { useAppStore } from '../stores/appStore'
import type { AskAnswerData, ChatUserItem, ChatAssistantItem, ChatToolGroup, ChatToolItem } from './chatModel'
import { toolIcon } from './chatModel'

/** F7：长按（480ms）/ 右键打开消息菜单；拖动或滚动超过 10px 取消。 */
function useMessageMenu(text: string) {
  const [menu, setMenu] = useState<MessageMenuState | null>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const timer = useRef<number | null>(null)
  const origin = useRef<{ x: number; y: number } | null>(null)
  // 长按后浏览器还会补发一次 contextmenu，800ms 内忽略，避免菜单闪两次
  const suppressUntil = useRef(0)

  const cancel = () => {
    if (timer.current != null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
  }
  const openAt = (x: number, y: number) => {
    const host = hostRef.current
    if (!host) return
    const clean = plainText(text)
    setMenu({ x, y, text: clean, sentence: plainText(sentenceAtPoint(host, x, y, text)) })
    suppressUntil.current = Date.now() + 800
  }

  useEffect(() => cancel, [])

  const handlers = {
    ref: hostRef,
    onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return
      origin.current = { x: event.clientX, y: event.clientY }
      cancel()
      timer.current = window.setTimeout(() => {
        if (origin.current) openAt(origin.current.x, origin.current.y)
      }, 480)
    },
    onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!origin.current) return
      if (Math.hypot(event.clientX - origin.current.x, event.clientY - origin.current.y) > 10) {
        origin.current = null
        cancel()
      }
    },
    onPointerUp: () => {
      origin.current = null
      cancel()
    },
    onPointerCancel: () => {
      origin.current = null
      cancel()
    },
    onPointerLeave: () => {
      origin.current = null
      cancel()
    },
    onContextMenu: (event: ReactMouseEvent<HTMLDivElement>) => {
      event.preventDefault()
      cancel()
      origin.current = null
      if (Date.now() < suppressUntil.current) return
      openAt(event.clientX, event.clientY)
    },
  }

  return { menu, close: () => setMenu(null), handlers }
}

export function UserMessage({ item }: { item: ChatUserItem }) {
  const tripId = useTripStore(s => s.tripId)
  const readonly = useTripStore(s => s.readonly)
  const replayEnabled = useAppStore(s => s.clientConfig?.flags.replayLink !== false)
  const { menu, close, handlers } = useMessageMenu(item.text)
  return (
    <div className="msg-user" data-seq={item.event.seq}>
      {item.contextTags.length > 0 && (
        <div className="ctx-chips">
          {item.contextTags.map((c: any, i: number) => (
            <span className="ctx-chip" key={i}>
              <Icon name="pin" /> @{c.label}
            </span>
          ))}
        </div>
      )}
      <div className="bubble" {...handlers}>
        {item.text}
      </div>
      <span className="msg-time">{item.at || ''}</span>
      {menu && (
        <MessageMenu
          state={menu}
          onClose={close}
          canQuote={!readonly}
          replayUrl={
            replayEnabled && tripId && item.event.turnId
              ? buildReplayUrl(tripId, item.event.turnId, item.event.seq)
              : null
          }
        />
      )}
    </div>
  )
}

export const AssistantMessage = memo(function AssistantMessage({ item }: { item: ChatAssistantItem }) {
  const trip = useTripStore(s => s.trip)
  const derived = useTripStore(s => s.derived)
  const tripId = useTripStore(s => s.tripId)
  const readonly = useTripStore(s => s.readonly)
  const openDrawer = useUiStore(s => s.openDrawer)
  const replayEnabled = useAppStore(s => s.clientConfig?.flags.replayLink !== false)
  const { menu, close, handlers } = useMessageMenu(item.text)
  // 只在「刚到达」的消息上做水墨晕开：历史消息在首屏一次性渲染，不该集体动
  const stamp = item.event.createdAt ? Date.parse(item.event.createdAt) : 0
  const inkIn = stamp > 0 && Date.now() - stamp < 20000
  // progressive 行程不再渲染老的「行程就绪」大卡：确认物是当天行程卡
  const showReady = item.card === 'ready' && trip?.planFlow !== 'progressive'
  return (
    <div
      className={`msg-ai${item.error ? ' msg-error' : ''}${inkIn ? ' ink-in' : ''}`}
      data-seq={item.event.seq}
    >
      <span className="avatar">
        <Icon name={item.error ? 'xCircle' : 'sparkle'} />
      </span>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div {...handlers}>
          <RichMessage segments={item.segments} fallback={item.text} />
        </div>
        {showReady && trip && derived && <ReadyCard trip={trip} derived={derived} onBooking={() => openDrawer('booking')} />}
        {showReady && trip && <Assumptions items={trip.constraints.assumptions || []} />}
        {item.at && <div className="msg-time">Trace · {item.at}</div>}
      </div>
      {menu && (
        <MessageMenu
          state={menu}
          onClose={close}
          canQuote={!readonly}
          replayUrl={
            replayEnabled && tripId && item.event.turnId
              ? buildReplayUrl(tripId, item.event.turnId, item.event.seq)
              : null
          }
        />
      )}
    </div>
  )
})

const TOOL_RUN_LABELS: Record<string, string> = {
  search_poi: '地点检索',
  plan_route: '路线计算',
  web_search: '网页检索',
  get_weather: '天气',
  opening_hours_lookup: '营业时间',
  fetch_page: '网页读取',
  place_detail: '地点详情',
  recall_research: '知识库检索',
}

/** 同一工具连续调用合并计数（U3）：只报告最长的一串，避免噪声。 */
function sameToolRun(items: ChatToolItem[]): string | null {
  let bestTool = ''
  let bestCount = 0
  let runTool = ''
  let runCount = 0
  for (const item of items) {
    if (item.call.tool === runTool) runCount += 1
    else {
      runTool = item.call.tool
      runCount = 1
    }
    if (runCount > bestCount) {
      bestCount = runCount
      bestTool = runTool
    }
  }
  if (bestCount < 2) return null
  return `${TOOL_RUN_LABELS[bestTool] || bestTool} ×${bestCount}`
}

export function ToolGroup({ group }: { group: ChatToolGroup }) {
  const running = group.items.some(i => !i.result)
  const failed = group.items.some(i => i.result && i.result.ok === false)
  const failedCount = group.items.filter(i => i.result && i.result.ok === false).length
  const researchTasks = group.items.flatMap(item =>
    item.call.tool === 'dispatch_research' && Array.isArray(item.result?.data?.results)
      ? (item.result!.data.results as any[])
      : [],
  )
  const hasResearch = researchTasks.length > 0
  const runLabel = sameToolRun(group.items)
  // 子 Agent 调研是用户要能看见的过程记录：跑完也保持展开，不要自动收起
  const [open, setOpen] = useState(running || hasResearch)
  const [thinkingOpen, setThinkingOpen] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const wasRunning = useRef(running)
  useEffect(() => {
    if (!running) {
      setElapsed(0)
      return
    }
    const started = Date.now()
    const timer = window.setInterval(
      () => setElapsed(Math.floor((Date.now() - started) / 1000)),
      1000,
    )
    return () => window.clearInterval(timer)
  }, [running])
  useEffect(() => {
    if (wasRunning.current && !running && !hasResearch) setOpen(false)
    wasRunning.current = running
  }, [running, hasResearch])
  const researchRoles = Array.from(new Set(researchTasks.map(task => task.role as string)))
  return (
    <div className={`tool-group${open ? ' open' : ''}`} role="group" aria-label="工具调用">
      <button className="tool-group-head" type="button" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        {running ? <span className="spinner spinner-sm" /> : <Icon name={failed ? 'xCircle' : 'checkCircle'} />}
        <span>
          {running
            ? hasResearch
              ? '正在等子 Agent 调研…'
              : '正在调用工具…'
            : failed
              ? '部分工具失败'
              : hasResearch
                ? '子 Agent 调研完成'
                : '工具调用完成'}
        </span>
        {hasResearch && !running ? (
          <span className="tg-research-tag">
            {researchRoles.map(role => SUBAGENT_ROLE_LABELS[role] || role).join(' / ')} · {researchTasks.length} 份摘要
          </span>
        ) : null}
        {!hasResearch && (
          <span className={`tg-count${failedCount ? ' has-fail' : ''}`}>
            {failedCount ? `${failedCount}/${group.items.length} 失败` : `${group.items.length} 项`}
          </span>
        )}
        {!hasResearch && runLabel && <span className="tg-run">{runLabel}</span>}
        {running && elapsed >= 3 && (
          <span className="tg-elapsed" title="单个工具的超时上限可在设置 → 规划里调整（默认 120 秒）">
            {elapsed}s{elapsed >= 20 ? ' · 仍在等待' : ''}
          </span>
        )}
        <Icon name="caretRight" className="caret" />
      </button>
      <div className="tool-group-body">
        {group.thinking && (
          <div className="thinking-row">
            {/* F2：默认不展示原始 CoT，只留一个折叠入口；工具摘要时间线才是主线 */}
            <button type="button" className="thinking-toggle" onClick={() => setThinkingOpen(v => !v)}>
              <Icon name={thinkingOpen ? 'caretDown' : 'caretRight'} /> 查看推理细节
              {running && elapsed > 0 && <span className="thinking-elapsed num">已琢磨 {elapsed}s</span>}
            </button>
            {thinkingOpen && <div className="thinking-text">{group.thinking}</div>}
          </div>
        )}
        {group.items.map(item => (
          <ToolItemView key={item.key} item={item} />
        ))}
      </div>
    </div>
  )
}

/** 工具失败的人类可读摘要，避免把一坨 JSON 直接丢给用户（M14）。 */
function describeToolFailure(data: any): string {
  const error = String(data?.error || data?.reason || 'failed')
  const missing = data?.missing ? ` · 缺少 ${data.missing}` : ''
  if (error === 'not_configured') return `这项能力还没接入${missing}`
  if (error === 'timeout') return '请求超时，稍后可以重试'
  if (error === 'rate_limited') return '调用太频繁，稍后再试'
  return `这次没成功（${error}）${missing}`
}

function ToolItemView({ item }: { item: ChatToolItem }) {
  const [expanded, setExpanded] = useState(false)
  const sending = useTripStore(s => s.sending)
  const status = !item.result ? 'running' : item.result.ok === false ? 'failed' : 'done'
  const data = item.result?.data
  const refreshable =
    !!item.result &&
    (item.call.tool === 'search_poi' || item.call.tool === 'plan_route')
  const requestRefresh = () => {
    if (sending) return
    const args = item.call.args || {}
    const content = [
      `请用 refresh=true 重新执行一次 ${item.call.tool}，这是用户主动要求最新数据，不要复用旧缓存：`,
      JSON.stringify(args),
    ].join('\n')
    void useTripStore.getState().send({ content })
  }
  const json = data ? JSON.stringify(data, null, 2) : null
  // F1：结果摘要才是「查到了什么」；进行时文案（正在搜索…）在完成后不再展示
  const title = item.result
    ? item.result.summary || item.call.tool
    : item.call.summary || item.call.tool
  const research = item.call.tool === 'dispatch_research' ? data?.results : null
  // U3：注册过的工具渲染结果卡；未注册的走 summary + 原始 JSON 兜底
  const card =
    item.result?.ok !== false && hasToolCard(item.call.tool) ? (
      <ToolResultCard tool={item.call.tool} data={data} />
    ) : null
  const pendingResearch =
    item.call.tool === 'dispatch_research' && !item.result
      ? (Array.isArray(item.call.args?.tasks) ? (item.call.args.tasks as any[]) : [])
      : []
  return (
    <div className={`tool-item ${status}`}>
      <span className="ti-icon">
        {status === 'running' ? <span className="spinner spinner-sm" /> : <Icon name={status === 'failed' ? 'xCircle' : toolIcon(item.call.tool)} />}
      </span>
      <div className="ti-main">
        <div className="ti-title">{title}</div>
        {item.result?.error && <div className="ti-result">{item.result.error.message || item.result.error}</div>}
        {json && !item.result?.error && (data as any)?.ok === false && (
          // 结构化摘要优先：JSON 只在「查看结果」里展开（M14）
          <div className="ti-result">{describeToolFailure(data)}</div>
        )}
        {item.result?.cached && <span className="ti-cached">复用缓存</span>}
        {refreshable && (
          <button
            type="button"
            className="ti-refresh"
            disabled={sending}
            onClick={requestRefresh}
          >
            刷新这个地点/路段
          </button>
        )}
        {pendingResearch.length > 0 && <PendingResearch tasks={pendingResearch} turnId={item.turnId} />}
        {Array.isArray(research) && research.length > 0 && <ResearchDigest results={research} turnId={item.turnId} />}
        {card}
        {json &&
          (card ? (
            <details className="ti-raw">
              <summary className="ti-expand">原始数据</summary>
              <pre className="ti-json ti-json-details">{json}</pre>
            </details>
          ) : (
            <>
              <button
                type="button"
                className="ti-expand"
                onClick={e => {
                  e.stopPropagation()
                  setExpanded(v => !v)
                }}
              >
                <Icon name={expanded ? 'caretDown' : 'caretRight'} /> {expanded ? '收起' : '查看结果'}
              </button>
              <pre className="ti-json" style={{ display: expanded ? 'block' : undefined }}>
                {json}
              </pre>
            </>
          ))}
      </div>
    </div>
  )
}

function PendingResearch({ tasks, turnId }: { tasks: any[]; turnId?: string }) {
  const openSubagent = useUiStore(s => s.openSubagent)
  return (
    <div className="research-digest pending">
      {tasks.map(task => {
        const taskId = task.taskId || task.task_id
        return (
          <div
            className="rd-item rd-pending"
            key={taskId || task.goal}
            role="button"
            tabIndex={0}
            onClick={() => taskId && openSubagent(subagentKey(turnId, String(taskId)))}
            onKeyDown={event => {
              if ((event.key === 'Enter' || event.key === ' ') && taskId) {
                event.preventDefault()
                openSubagent(subagentKey(turnId, String(taskId)))
              }
            }}
          >
            <span className="spinner spinner-sm" />
            <span className="rd-role">{SUBAGENT_ROLE_LABELS[task.role] || task.role}</span>
            <span className="rd-goal">{task.goal}</span>
            <Icon name="chevronRight" className="rd-open" />
          </div>
        )
      })}
    </div>
  )
}

/** 子 Agent 调研摘要：每个任务一张卡，点击把对话区切换成该子 Agent 的运行详情。 */
function ResearchDigest({ results, turnId }: { results: any[]; turnId?: string }) {
  const openSubagent = useUiStore(s => s.openSubagent)
  return (
    <div className="research-digest">
      {results.map(task => {
        const taskId = task.taskId || task.task_id
        const findings = Array.isArray(task.findings) ? task.findings : []
        const gaps = Array.isArray(task.gaps) ? task.gaps : []
        const stepCount = Array.isArray(task.trace?.steps)
          ? task.trace.steps.length
          : Array.isArray(task.steps)
            ? task.steps.length
            : null
        const open = () => taskId && openSubagent(subagentKey(turnId, String(taskId)))
        return (
          <div
            className={`rd-item rd-${task.status || 'ok'}`}
            key={taskId || task.role}
            role="button"
            tabIndex={0}
            aria-label={`打开子 Agent「${SUBAGENT_ROLE_LABELS[task.role] || task.role}」运行详情`}
            onClick={open}
            onKeyDown={event => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                open()
              }
            }}
          >
            <div className="rd-head">
              <span className="rd-role">{SUBAGENT_ROLE_LABELS[task.role] || task.role}</span>
              <span className={`rd-state rd-state-${task.status || 'ok'}`}>
                {SUBAGENT_STATUS_LABELS[task.status || 'ok'] || task.status}
              </span>
              <span className="rd-count">
                {findings.length} 条结论{stepCount != null ? ` · ${stepCount} 步` : ''}
              </span>
              <Icon name="chevronRight" className="rd-open" />
            </div>
            {task.summary ? <div className="rd-summary">{task.summary}</div> : null}
            {findings.length > 0 && (
              <ul className="rd-findings">
                {findings.slice(0, 4).map((finding: any, index: number) => (
                  <li key={index}>
                    <span className={`rd-kind rd-kind-${finding.kind || 'clue'}`}>
                      {finding.kind === 'fact' ? '事实' : finding.kind === 'experience' ? '经验' : '线索'}
                    </span>
                    <span className="rd-claim">{finding.claim}</span>
                    {finding.evidence?.length ? (
                      // 证据不能只留第一条：全部列出，超过 3 条折叠（M15）
                      finding.evidence.length <= 3 ? (
                        <span className="rd-links">
                          {finding.evidence.map((ev: any, evIndex: number) =>
                            ev?.url ? (
                              <SourceLink
                                key={evIndex}
                                url={ev.url}
                                label={`出处${evIndex ? evIndex + 1 : ''}`}
                                className="source-link-sm"
                              />
                            ) : null,
                          )}
                        </span>
                      ) : (
                        <details className="rd-links-more">
                          <summary>出处 ×{finding.evidence.length}</summary>
                          {finding.evidence.map((ev: any, evIndex: number) =>
                            ev?.url ? (
                              <SourceLink
                                key={evIndex}
                                url={ev.url}
                                label={`出处${evIndex + 1}`}
                                className="source-link-sm"
                              />
                            ) : null,
                          )}
                        </details>
                      )
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            {gaps.length > 0 && <div className="rd-gaps">没查到：{gaps.slice(0, 3).join('；')}</div>}
          </div>
        )
      })}
    </div>
  )
}

export function ThinkingNote({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="thinking-note">
      {/* F2：模型原始推理默认收起，避免英文/重复内容占据对话主线 */}
      <button type="button" className="thinking-toggle" onClick={() => setOpen(v => !v)}>
        <Icon name={open ? 'caretDown' : 'caretRight'} /> 查看推理细节
      </button>
      {open && <div className="thinking-text">{text}</div>}
    </div>
  )
}

const CITY_HINTS = ['城市', '出发地', '出发城市', '从哪里出发', '从哪出发', '哪座城市']
const DATE_HINTS = ['什么时候', '日期', '哪几天', '几号', '时间段', '出发日', '返程日']

/** 历史卡片没有 input 字段：按题面推断该用什么控件，老事件刷新后也能用选择器。 */
function askInputOf(q: AskUserQuestion): 'chips' | 'city' | 'date' {
  if (q.input === 'city' || q.input === 'date') return q.input
  const text = q.question || ''
  if (CITY_HINTS.some(hint => text.includes(hint))) return 'city'
  if (DATE_HINTS.some(hint => text.includes(hint))) return 'date'
  return 'chips'
}

export function AskCard({
  ask,
  answer,
  onAnswer,
  readonly,
}: {
  ask: AskUser
  answer?: { answers: AskAnswerData[]; freeText?: string | null }
  onAnswer: (askId: string | null, answers: AskUserAnswer[], freeText: string | null) => void
  readonly?: boolean
}) {
  const [selected, setSelected] = useState<Record<number, string[]>>({})
  const [notes, setNotes] = useState<Record<number, string>>({})
  /** 「其他」选项的自填内容：日期/目的地这类 chips 列不全时必须能补充 */
  const [custom, setCustom] = useState<Record<number, string>>({})
  /** 城市/日期选择器填的值（按题目索引） */
  const [picked, setPicked] = useState<Record<number, string>>({})
  /** 备注默认收起：选中一项就弹一个 textarea 会把卡片越撑越高 */
  const [noteOpen, setNoteOpen] = useState<Record<number, boolean>>({})
  const cityListId = useId()
  const [freeMode, setFreeMode] = useState(false)
  const [freeText, setFreeText] = useState('')
  const [hint, setHint] = useState<string | null>(null)
  const freeInputRef = useRef<HTMLInputElement>(null)
  const trip = useTripStore(s => s.trip)

  const answered = !!answer
  // S1.5 景点确认：候选池 + 多选 + 补充输入，专用卡片（不是普通 chips 列表）
  if (ask.purpose === 'spots') {
    return (
      <SpotPickCard
        ask={ask}
        answer={answer}
        onAnswer={onAnswer}
        readonly={readonly}
      />
    )
  }
  // 景点清单最终确认：展示已选清单与整体取舍，两个语义按钮
  if (ask.purpose === 'spots_lock') {
    return (
      <SpotsLockCard
        ask={ask}
        answer={answer}
        onAnswer={onAnswer}
        readonly={readonly}
      />
    )
  }
  // 骨架确认卡（01 §3.2、04 §4）：摘要表格式布局，不是普通选项列表。
  // 已回答也渲染，保证「确认后第一天填充失败」时还能回去改分天。
  if (ask.purpose === 'skeleton') {
    return (
      <SkeletonAskCard
        ask={ask}
        onAnswer={onAnswer}
        readonly={readonly}
        answered={answered}
      />
    )
  }
  if (answered) {
    return <AnsweredAsk ask={ask} answer={answer} />
  }
  // 旧流程留在事件流里的 outline 卡：S1.5 未锁定景点前不生效（服务端也会拦新卡）
  if (
    ask.purpose === 'outline' &&
    trip?.planFlow === 'progressive' &&
    !(trip?.days.length) &&
    !trip?.spotsConfirmed
  ) {
    return (
      <div className="ask-card answered spot-lock-card" role="status">
        <div className="ask-card-head">
          <Icon name="info" />
          <span className="ask-head-title">路线方案已暂停</span>
        </div>
        <div className="spot-existing">
          当前还在 S1.5 景点确认阶段：先确认景点清单，再选路线。这张旧卡不生效。
        </div>
      </div>
    )
  }
  // 空问题卡不渲染：服务端解析失败时宁可整块不显示，也不要出现一张「0 个问题」的卡
  if (!ask.questions || ask.questions.length === 0) return null

  const anySelected =
    Object.values(selected).some(v => v.length > 0) ||
    Object.values(picked).some(v => v.trim().length > 0) ||
    Object.values(custom).some(v => (v || '').trim().length > 0)

  /** 没选项直接点提交时，不静默失败：展开自由输入并给一句提示。 */
  const openFree = (message: string) => {
    setHint(message)
    setFreeMode(true)
    window.setTimeout(() => freeInputRef.current?.focus(), 30)
  }

  const toggle = (qi: number, id: string, multi: boolean) => {
    setSelected(prev => {
      const cur = prev[qi] || []
      if (multi) {
        return { ...prev, [qi]: cur.includes(id) ? cur.filter(x => x !== id) : [...cur, id] }
      }
      return { ...prev, [qi]: [id] }
    })
  }

  const submit = () => {
    if (!anySelected) {
      openFree('先选一个选项，或直接在这里输入你的想法。')
      return
    }
    setHint(null)
    // 未选的题保留空 optionIds：后端会把它们当「跳过，按默认」处理，
    // 模型由此能区分「用户跳过」和「没问过」（02 §4.2）。
    const answers: AskUserAnswer[] = ask.questions.map((_q, qi) => {
      const ids = selected[qi] || []
      const customText = (custom[qi] || '').trim()
      const pickedText = (picked[qi] || '').trim()
      return {
        questionIndex: qi,
        optionIds: ids,
        note: notes[qi] || '',
        // 每题都允许用户自己填：不依赖模型是否给了「其他」选项
        freeText: customText || null,
        value: pickedText || null,
      }
    })
    onAnswer(ask.askId || null, answers, null)
  }

  const submitFree = () => {
    if (!freeText.trim()) {
      setHint('先写一句你的想法，或在上方选择选项。')
      freeInputRef.current?.focus()
      return
    }
    setHint(null)
    onAnswer(ask.askId || null, [], freeText.trim())
  }

  return (
    <div className="ask-card" role="form" aria-label="AI 提问">
      <div className="ask-card-head">
        <Icon name="chat" />
        <span className="ask-head-title">{ask.intro || '需要确认几件事'}</span>
        <span className="chip chip-primary ask-badge">{ask.questions.length} 个问题</span>
      </div>
      <div className="ask-questions">
        {ask.questions.map((q, qi) => {
          const chosen = selected[qi] || []
          return (
            <div className="ask-question" key={qi}>
              <div className="ask-q-label">
                {q.question} <span className="q-hint">{q.multi ? '可多选' : '单选'}</span>
              </div>
              <div className="ask-options" role={q.multi ? 'group' : 'radiogroup'}>
                {q.options.map(o => {
                  const on = chosen.includes(o.id)
                  return (
                    <button
                      type="button"
                      key={o.id}
                      className={`ask-opt${on ? ' selected' : ''}`}
                      role={q.multi ? 'checkbox' : 'radio'}
                      aria-checked={on}
                      onClick={() => toggle(qi, o.id, q.multi)}
                    >
                      {on && <Icon name="check" />} {o.label}
                    </button>
                  )
                })}
              </div>
              {!readonly && askInputOf(q) === 'chips' && (
                <div className="ask-custom-row">
                  <Icon name="edit" />
                  <input
                    className="ask-custom-input"
                    type="text"
                    aria-label={`${q.question} · 自己填`}
                    placeholder={
                      q.options.length
                        ? '不在上面？自己填，例如：1 人 / 8 天 / 想住禾木'
                        : '自己填'
                    }
                    value={custom[qi] || ''}
                    onChange={e => setCustom(prev => ({ ...prev, [qi]: e.target.value }))}
                  />
                </div>
              )}
              {!readonly && askInputOf(q) === 'city' && (
                <div className="ask-picker">
                  <Icon name="pin" />
                  <input
                    className="ask-picker-input"
                    type="text"
                    list={cityListId}
                    aria-label={`${q.question} · 城市`}
                    placeholder="输入或选择城市，如：成都"
                    value={picked[qi] || ''}
                    onChange={e => setPicked(prev => ({ ...prev, [qi]: e.target.value }))}
                  />
                </div>
              )}
              {!readonly && askInputOf(q) === 'date' && (
                <div className="ask-picker">
                  <Icon name="calendar" />
                  <input
                    className="ask-picker-input"
                    type="date"
                    aria-label={`${q.question} · 日期`}
                    value={picked[qi] || ''}
                    onChange={e => setPicked(prev => ({ ...prev, [qi]: e.target.value }))}
                  />
                  <span className="ask-picker-hint">选具体日期，返程可在备注里写</span>
                </div>
              )}
              {(chosen.length > 0 ||
                (picked[qi] || '').trim().length > 0 ||
                (custom[qi] || '').trim().length > 0) &&
                !readonly && (
                <button
                  type="button"
                  className={`ask-note-toggle${notes[qi]?.trim() ? ' filled' : ''}`}
                  aria-expanded={!!noteOpen[qi]}
                  onClick={() => setNoteOpen(prev => ({ ...prev, [qi]: !prev[qi] }))}
                >
                  <Icon name="edit" />
                  {notes[qi]?.trim() ? '备注已填' : '加备注'}
                  <Icon name={noteOpen[qi] ? 'caretDown' : 'caretRight'} />
                </button>
              )}
              {noteOpen[qi] && !readonly && (
                <div className="ask-note visible">
                  <label>备注（可选）</label>
                  <textarea
                    rows={1}
                    placeholder={q.noteHint || q.options[0]?.noteHint || '补充说明…'}
                    value={notes[qi] || ''}
                    onChange={e => setNotes(prev => ({ ...prev, [qi]: e.target.value }))}
                  />
                </div>
              )}
            </div>
          )
        })}
      </div>
      <datalist id={cityListId}>
        {DEPARTURE_CITIES.map(city => (
          <option value={city} key={city} />
        ))}
      </datalist>
      <div className={`ask-free-input${freeMode ? ' visible' : ''}`}>
        <div className="fi-row">
          <input
            ref={freeInputRef}
            type="text"
            placeholder="直接输入你的想法…"
            aria-label="自由输入"
            value={freeText}
            onChange={e => setFreeText(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') submitFree()
            }}
          />
          <button className="btn btn-primary btn-sm" type="button" onClick={submitFree}>
            发送
          </button>
        </div>
      </div>
      {hint && (
        <div className="ask-hint" role="status">
          <Icon name="info" /> {hint}
        </div>
      )}
      {!freeMode && (
        <div className="ask-card-foot">
          {ask.allowSkip !== false && !readonly ? (
            <button type="button" className="ask-skip foot-skip" onClick={() => openFree('')}>
              <Icon name="chat" /> 跳过这些，直接和 AI 沟通
            </button>
          ) : (
            <span className="foot-hint">选择选项后可提交；没选的题按默认处理</span>
          )}
          <button className="btn btn-primary ask-submit" type="button" onClick={submit}>
            下一步 <Icon name="arrowUpRight" />
          </button>
        </div>
      )}
    </div>
  )
}

function SpotPickedSummary({
  candidates,
  answer,
  locked,
}: {
  candidates: SpotCandidate[]
  answer: { answers: AskAnswerData[]; freeText?: string | null }
  locked: boolean
}) {
  const first = answer.answers?.[0]
  const ids = first?.optionIds || []
  const names = candidates
    .filter(candidate => ids.includes(candidate.candidateId))
    .map(candidate => candidate.name)
  const free = first?.freeText || answer.freeText || ''
  return (
    <div className="ask-card answered spot-card">
      <div className="ask-card-head">
        <Icon name="checkCircle" />
        <span className="ask-head-title">{locked ? '景点清单已锁定' : '已提交景点选择'}</span>
        <span className="chip ask-badge">
          <Icon name="lock" /> 只读
        </span>
      </div>
      <div className="ask-answered-row">
        <span className="aq">选中的景点</span>
        <span className="av">{names.length ? names.join('、') : '—'}</span>
      </div>
      {free ? (
        <div className="ask-answered-row">
          <span className="aq">补充要求</span>
          <span className="av">{free}</span>
        </div>
      ) : null}
    </div>
  )
}

/**
 * S1.5 景点选择卡（progressive-plan 06）：按区域分组的多选列表 + 补充输入。
 * 选项 id 就是 SpotCandidate.candidate_id，提交后服务端直接落库，不靠模型转述。
 */
export function SpotPickCard({
  ask,
  answer,
  onAnswer,
  readonly,
}: {
  ask: AskUser
  answer?: { answers: AskAnswerData[]; freeText?: string | null }
  onAnswer: (askId: string | null, answers: AskUserAnswer[], freeText: string | null) => void
  readonly?: boolean
}) {
  const trip = useTripStore(s => s.trip)
  const sending = useTripStore(s => s.sending)
  const candidates = trip?.spotCandidates || []
  const preselected = trip?.spotSelection?.selectedIds || []
  const [selected, setSelected] = useState<string[]>(() =>
    preselected.filter(id => candidates.some(candidate => candidate.candidateId === id)),
  )
  const [extra, setExtra] = useState('')
  const [hint, setHint] = useState<string | null>(null)
  /** 用户动过勾选后，服务端 plan_patch 不再把预选强行盖回来 */
  const [touched, setTouched] = useState(false)

  // 候选池重新提交（propose_spots 更新）时同步预选：保留用户已经改过的选择，
  // 只有用户还没动过、且全部失效时才回到服务端的默认预选。
  useEffect(() => {
    setSelected(prev => {
      const valid = new Set(candidates.map(candidate => candidate.candidateId))
      const kept = prev.filter(id => valid.has(id))
      if (touched) return kept
      return kept.length ? kept : preselected.filter(id => valid.has(id))
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trip?.version, candidates.length, touched])

  if (!candidates.length) {
    return (
      <div className="ask-card spot-card">
        <div className="ask-card-head">
          <Icon name="pin" />
          <span className="ask-head-title">景点确认</span>
        </div>
        <div className="spot-empty">候选景点还没准备好，稍等或让 agent 重新提交。</div>
      </div>
    )
  }
  if (answer) {
    return (
      <SpotPickedSummary
        candidates={candidates}
        answer={answer}
        locked={!!trip?.spotsConfirmed}
      />
    )
  }

  const groups = new Map<string, SpotCandidate[]>()
  for (const candidate of candidates) {
    const key = candidate.region || '其他'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(candidate)
  }
  const toggle = (id: string) => {
    if (readonly) return
    setTouched(true)
    setSelected(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]))
  }
  const totalHours = candidates
    .filter(candidate => selected.includes(candidate.candidateId))
    .reduce((sum, candidate) => sum + (candidate.suggestedHours || 0), 0)
  const submit = () => {
    if (!selected.length && !extra.trim()) {
      setHint('先选至少一个景点，或在下方补充想去的景点 / 特殊要求。')
      return
    }
    setHint(null)
    onAnswer(
      ask.askId || null,
      [
        {
          questionIndex: 0,
          optionIds: selected,
          note: '',
          freeText: extra.trim() || null,
          value: null,
        },
      ],
      null,
    )
  }

  return (
    <div className="ask-card spot-card" role="form" aria-label="景点确认">
      <div className="ask-card-head">
        <Icon name="pin" />
        <span className="ask-head-title">{ask.intro || '先圈定想去的景点'}</span>
        <span className="chip chip-primary ask-badge">
          已选 {selected.length}/{candidates.length}
        </span>
        {!readonly && selected.length > 0 && (
          <button
            type="button"
            className="chip spot-clear"
            onClick={() => {
              setTouched(true)
              setSelected([])
            }}
          >
            清空
          </button>
        )}
      </div>
      <div className="spot-groups">
        {[...groups.entries()].map(([region, items]) => (
          <div className="spot-group" key={region}>
            <div className="spot-group-title">
              {region}
              <span>{items.length}</span>
            </div>
            {items.map(candidate => {
              const on = selected.includes(candidate.candidateId)
              return (
                <button
                  type="button"
                  key={candidate.candidateId}
                  className={`spot-item${on ? ' selected' : ''}`}
                  role="checkbox"
                  aria-checked={on}
                  disabled={readonly}
                  onClick={() => toggle(candidate.candidateId)}
                >
                  <span className="spot-check">{on ? <Icon name="check" /> : null}</span>
                  <span className="spot-main">
                    <span className="spot-name">
                      {candidate.name}
                      {candidate.needsVerification && (
                        <span className="spot-warn">待定位</span>
                      )}
                      {candidate.origin === 'user' && (
                        <span className="spot-tag user">你补充</span>
                      )}
                    </span>
                    {candidate.why && <span className="spot-why">{candidate.why}</span>}
                    <span className="spot-meta">
                      {candidate.suggestedHours
                        ? `约 ${candidate.suggestedHours}h`
                        : '时长待定'}
                      {candidate.tags?.length
                        ? ` · ${candidate.tags.slice(0, 3).join(' / ')}`
                        : ''}
                    </span>
                  </span>
                </button>
              )
            })}
          </div>
        ))}
      </div>
      {trip?.spotSelection?.requirements?.length ? (
        <div className="spot-existing">
          已记录的补充要求：{trip.spotSelection.requirements.slice(-3).join('；')}
        </div>
      ) : null}
      {!readonly && (
        <label className="spot-extra">
          <span>补充候选外的景点，或写下特殊要求</span>
          <textarea
            rows={2}
            placeholder="例如：还想加赛里木湖；不想爬山；带老人，每天最多 2 个点"
            value={extra}
            onChange={event => setExtra(event.target.value)}
          />
        </label>
      )}
      {hint && (
        <div className="ask-hint" role="status">
          <Icon name="info" /> {hint}
        </div>
      )}
      <div className="ask-card-foot">
        <span className="foot-hint">
          已选 {selected.length} 个
          {totalHours > 0 ? ` · 建议合计约 ${totalHours}h` : ''}
        </span>
        <button
          className="btn btn-primary ask-submit"
          type="button"
          onClick={submit}
          disabled={readonly || sending}
        >
          提交选择 <Icon name="arrowUpRight" />
        </button>
      </div>
    </div>
  )
}

function SpotLockList({
  candidates,
  onRemove,
  removingId,
}: {
  candidates: SpotCandidate[]
  /** 已锁定的清单允许逐项删除（移动端友好） */
  onRemove?: (candidateId: string) => void
  removingId?: string | null
}) {
  if (!candidates.length) return null
  const totalHours = candidates.reduce(
    (sum, candidate) => sum + (candidate.suggestedHours || 0),
    0,
  )
  return (
    <div className="spot-lock-list">
      <div className="spot-lock-summary">
        共 {candidates.length} 个
        {totalHours > 0 ? ` · 建议停留约 ${totalHours}h` : ''}
      </div>
      {candidates.map(candidate => (
        <div className="spot-lock-row" key={candidate.candidateId}>
          <span className="spot-lock-name">{candidate.name}</span>
          <span className="spot-lock-meta">
            {candidate.region || '未分区域'}
            {candidate.suggestedHours ? ` · 约 ${candidate.suggestedHours}h` : ''}
            {candidate.needsVerification ? ' · 待定位' : ''}
          </span>
          {onRemove && (
            <button
              type="button"
              className="spot-lock-remove"
              aria-label={`从清单删除${candidate.name}`}
              disabled={removingId === candidate.candidateId}
              onClick={() => onRemove(candidate.candidateId)}
            >
              {removingId === candidate.candidateId ? (
                <span className="spinner spinner-sm" />
              ) : (
                '×'
              )}
            </button>
          )}
        </div>
      ))}
    </div>
  )
}

/**
 * 景点清单最终确认卡（S1.5 第 4 步）：展示已选清单 + 取舍说明入口，
 * 两个语义按钮由服务端识别（spots_lock → spots_confirmed=true）。
 */
export function SpotsLockCard({
  ask,
  answer,
  onAnswer,
  readonly,
}: {
  ask: AskUser
  answer?: { answers: AskAnswerData[]; freeText?: string | null }
  onAnswer: (askId: string | null, answers: AskUserAnswer[], freeText: string | null) => void
  readonly?: boolean
}) {
  const trip = useTripStore(s => s.trip)
  const sending = useTripStore(s => s.sending)
  const storeReadonly = useTripStore(s => s.readonly)
  const removeSelectedSpot = useTripStore(s => s.removeSelectedSpot)
  const candidates = trip?.spotCandidates || []
  const selectedIds = trip?.spotSelection?.selectedIds || []
  const selected = candidates.filter(candidate =>
    selectedIds.includes(candidate.candidateId),
  )
  const locked = !!trip?.spotsConfirmed
  const canEdit = !readonly && !storeReadonly
  const [note, setNote] = useState('')
  const [removingId, setRemovingId] = useState<string | null>(null)
  const remove = async (candidateId: string) => {
    if (!canEdit || removingId) return
    setRemovingId(candidateId)
    try {
      await removeSelectedSpot(candidateId)
    } finally {
      setRemovingId(null)
    }
  }
  const question = ask.questions[0]
  const options = question?.options || []
  const agree = options.find(option => option.id === 'lock') || options[0]
  const adjust = options.find(option => option.id === 'adjust') || options[1]

  const submit = (optionId: string | undefined, withNote: boolean) => {
    if (!optionId) return
    onAnswer(
      ask.askId || null,
      [
        {
          questionIndex: 0,
          optionIds: [optionId],
          note: withNote ? note.trim() : '',
          freeText: null,
          value: null,
        },
      ],
      null,
    )
  }

  if (answer) {
    const chosenId = answer.answers?.[0]?.optionIds?.[0]
    const reopened = chosenId === 'lock' && !locked
    const label =
      options.find(option => option.id === chosenId)?.label ||
      (locked ? '已锁定' : '已提交')
    return (
      <div className="ask-card answered spot-lock-card">
        <div className="ask-card-head">
          <Icon name={locked ? 'checkCircle' : 'info'} />
          <span className="ask-head-title">
            {locked ? '景点清单已锁定' : reopened ? '清单已重新打开' : '已提交景点确认'}
          </span>
        </div>
        <div className="ask-answered-row">
          <span className="aq">你的选择</span>
          <span className="av">{label}</span>
        </div>
        <SpotLockList
          candidates={selected}
          onRemove={locked && canEdit ? remove : undefined}
          removingId={removingId}
        />
        {locked && canEdit && (
          <div className="spot-existing">
            点每行右侧的 × 删除景点；删除后清单会重新打开，并给你一张新的确认卡。
          </div>
        )}
      </div>
    )
  }

  return (
    <div
      className={`ask-card spot-lock-card${locked ? ' locked' : ''}`}
      role="form"
      aria-label="确认景点清单"
    >
      <div className="ask-card-head">
        <Icon name="checkCircle" />
        <span className="ask-head-title">
          {ask.intro || '确认锁定这份景点清单？'}
        </span>
        <span className="chip ask-badge">
          {locked ? '已锁定' : `${selected.length} 个`}
        </span>
      </div>
      <SpotLockList candidates={selected} />
      {trip?.spotSelection?.requirements?.length ? (
        <div className="spot-existing">
          你的补充要求：{trip.spotSelection.requirements.slice(-3).join('；')}
        </div>
      ) : null}
      {!readonly && (
        <label className="spot-extra">
          <span>要调整的话，写一句想加 / 减哪个点（可选）</span>
          <textarea
            rows={2}
            value={note}
            onChange={event => setNote(event.target.value)}
            placeholder="例如：去掉天池；时间太紧就砍魔鬼城；加赛里木湖"
          />
        </label>
      )}
      {!readonly && (
        <div className="ask-card-foot">
          {adjust && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={sending}
              onClick={() => submit(adjust.id, true)}
            >
              还要调整
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary ask-submit"
            disabled={sending || locked || selected.length === 0}
            onClick={() => submit(agree?.id, false)}
          >
            <Icon name="check" /> 同意，锁定清单
          </button>
        </div>
      )}
    </div>
  )
}

function AnsweredAsk({ ask, answer }: { ask: AskUser; answer?: { answers: AskAnswerData[]; freeText?: string | null } }) {
  const rows = ask.questions.map((q, qi) => {
    const ans = answer?.answers.find(a => a.questionIndex === qi)
    const labels = (ans?.optionIds || [])
      .map(id => q.options.find(o => o.id === id)?.label || id)
      .join('、')
    if (!labels && !ans?.note && !ans?.value && !ans?.freeText) return null
    return (
      <div className="ask-answered-row" key={qi}>
        <span className="aq">{q.question}</span>
        <span className="av">{labels || ans?.value || '—'}</span>
        {labels && ans?.value ? <span className="an">{ans.value}</span> : null}
        {ans?.freeText ? <span className="an">自己填：{ans.freeText}</span> : null}
        {ans?.note ? <span className="an">备注：{ans.note}</span> : null}
      </div>
    )
  })
  return (
    <div className="ask-card answered">
      <div className="ask-card-head">
        <Icon name="checkCircle" />
        <span className="ask-head-title">已回答</span>
        <span className="chip ask-badge">
          <Icon name="lock" /> 只读
        </span>
      </div>
      {rows}
      {answer?.freeText ? (
        <div className="ask-answered-row">
          <span className="aq">自由输入</span>
          <span className="av">{answer.freeText}</span>
        </div>
      ) : null}
    </div>
  )
}

export function ReadyCard({
  trip,
  derived,
  onBooking,
}: {
  trip: Trip
  derived: NonNullable<ReturnType<typeof useTripStore.getState>['derived']>
  onBooking: () => void
}) {
  const stops = trip.days.reduce((n, d) => n + d.stops.length, 0)
  const conflicts = derived.conflicts
  const errors = conflicts.filter(c => c.severity === 'error').length
  const bookingCount = derived.bookingTimeline.length
  return (
    <div className="ready-card">
      <div className="ready-head">
        <span className="rh-icon">
          <Icon name="route" />
        </span>
        <div>
          <div className="rh-title">行程就绪 · {trip.title || '北疆大环线'}</div>
          <div className="rh-sub">
            {trip.days.length} 天 · {fmtDate(trip.constraints.dateRange?.start)}–{fmtDate(trip.constraints.dateRange?.end)} ·{' '}
            {trip.constraints.travelers} 人 · {trip.constraints.origin || '出发地'}往返
          </div>
        </div>
      </div>
      <div className="ready-stats">
        <div className="od-stat">
          <span className="st-num">{trip.days.length}</span>
          <span className="st-cap">天</span>
        </div>
        <div className="od-stat">
          <span className="st-num">{stops}</span>
          <span className="st-cap">地点</span>
        </div>
        <div className="od-stat">
          <span className="st-num">¥{(derived.budgetSummary.grandTotal / 10000).toFixed(1)}w</span>
          <span className="st-cap">总预算({trip.constraints.travelers}人)</span>
        </div>
        <div className="od-stat">
          <span className="st-num">{bookingCount}</span>
          <span className="st-cap">待预订项</span>
        </div>
      </div>
      <div className="ready-days">
        {trip.days.map(d => (
          <div className="ready-day-row" style={{ ['--day-color' as string]: `var(--day-${((d.dayIndex - 1) % 12) + 1})` } as React.CSSProperties} key={d.dayIndex}>
            <span className="rd-swatch" />
            <span className="rd-day">Day {d.dayIndex}</span>
            <span className="rd-date">{fmtDate(d.date)}</span>
            <span className="rd-theme">{d.theme}</span>
          </div>
        ))}
      </div>
      <div className="ready-foot">
        <span className="rf-note">
          {conflicts.length > 0 ? (
            <>
              <Icon name="warn" /> {errors} 项错误 · {conflicts.length - errors} 项警告待处理（见冲突面板）
            </>
          ) : (
            <>
              <Icon name="checkCircle" /> 校验通过，没有遗留冲突
            </>
          )}
        </span>
        <button className="btn btn-sm" type="button" onClick={onBooking}>
          <Icon name="calendar" /> 预订提醒清单
        </button>
      </div>
    </div>
  )
}

export function Assumptions({ items }: { items: string[] }) {
  const addContextTag = useUiStore(s => s.addContextTag)
  const focusComposer = useUiStore(s => s.focusComposer)
  const readonly = useTripStore(s => s.readonly)
  if (!items.length) return null
  return (
    <div className="assumption-note">
      <Icon name="info" />
      <span>
        {items.join('；')}。
        {!readonly && (
          <span
            className="an-edit"
            role="button"
            tabIndex={0}
            onClick={() => {
              addContextTag({ kind: 'assumption', label: '行程假设' })
              focusComposer()
            }}
            onKeyDown={e => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                addContextTag({ kind: 'assumption', label: '行程假设' })
                focusComposer()
              }
            }}
          >
            修改假设
          </span>
        )}
      </span>
    </div>
  )
}

export function ConflictChip({ conflict }: { conflict: { type: string; severity: string; message: string } }) {
  return (
    <span className={`chip ${conflict.severity === 'error' ? 'chip-error' : 'chip-warning'}`}>
      <Icon name={conflict.severity === 'error' ? 'xCircle' : 'warn'} /> {conflictTypeLabel[conflict.type] || conflict.type}
    </span>
  )
}


// ---------------------------------------------------------------------------
// 渐进式规划的新交互物（progressive-plan 04）
// ---------------------------------------------------------------------------

const DAY_STATUS_META: Record<DayStatus, { label: string; cls: string }> = {
  skeleton: { label: '待细化', cls: 'st-skeleton' },
  proposed: { label: '待确认', cls: 'st-proposed' },
  confirmed: { label: '已确认 ✓', cls: 'st-confirmed' },
}

export function dayStatusOf(day: Day): DayStatus {
  return day.status || 'confirmed'
}

/** 骨架确认卡：天级摘要表 + 两个语义选项（可以，开始细化 / 调整分天）。 */
export function SkeletonAskCard({
  ask,
  onAnswer,
  readonly,
  answered = false,
}: {
  ask: AskUser
  onAnswer: (askId: string | null, answers: AskUserAnswer[], freeText: string | null) => void
  readonly?: boolean
  /** 已点过「可以，开始细化」：仍可在「全部天还是 skeleton」时回去调整 */
  answered?: boolean
}) {
  const trip = useTripStore(s => s.trip)
  const tripId = useTripStore(s => s.tripId)
  const adoptDetail = useTripStore(s => s.adoptDetail)
  const question = ask.questions[0]
  const options = question?.options || []
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<DraftDay[]>([])
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [adding, setAdding] = useState(false)
  const [newDate, setNewDate] = useState('')
  const [newDestination, setNewDestination] = useState('')
  const [newRequirement, setNewRequirement] = useState('')
  const [anchorDraft, setAnchorDraft] = useState<Record<string, string>>({})
  const cardRef = useRef<HTMLDivElement | null>(null)
  const rowRefs = useRef<(HTMLDivElement | null)[]>([])
  const dragPointer = useRef<{
    index: number
    startY: number
    rects: { top: number; bottom: number; height: number }[]
  } | null>(null)
  const [dragState, setDragState] = useState<{
    index: number
    offsetY: number
    overIndex: number
  } | null>(null)
  const [landedKey, setLandedKey] = useState<string | null>(null)
  const canEdit =
    !readonly &&
    !!trip &&
    trip.days.length > 0 &&
    trip.days.every(day => (day.status || 'confirmed') === 'skeleton')

  const startEdit = () => {
    if (!trip || readonly) return
    setDraft(draftFromTrip(trip))
    setNote('')
    setEditing(true)
    setAdding(false)
    // 对话可能已经滚到底部，编辑区在屏幕外：进入编辑后把卡片顶部拉回视野
    window.requestAnimationFrame(() => {
      cardRef.current?.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
    })
  }
  useEffect(() => {
    if (!trip) return
    setDraft(current => (editing ? current : draftFromTrip(trip)))
  }, [trip?.version, editing])

  if (!question) return null

  const update = (index: number, patch: Partial<DraftDay>) =>
    setDraft(rows => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  const moveRow = (from: number, to: number) =>
    setDraft(rows => {
      if (to < 0 || to >= rows.length || from === to) return rows
      const next = [...rows]
      const [item] = next.splice(from, 1)
      next.splice(to, 0, item)
      return next
    })

  /** 指针拖拽：拖起的行跟手、目标行显示插入线、松手重排 + 回弹动画。 */
  const beginDrag = (event: React.PointerEvent, index: number) => {
    if (!editing) return
    event.preventDefault()
    // 捕获指针：拖过别的行/输入框时仍然收到 pointermove
    try {
      ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    } catch {
      /* ignore */
    }
    // 注意：DOMRect 的属性在原型上，{...rect} 会得到空对象；必须显式取数字
    const rects = draft
      .map((_, i) => {
        const rect = rowRefs.current[i]?.getBoundingClientRect()
        return rect ? { top: rect.top, bottom: rect.bottom, height: rect.height } : null
      })
      .filter((rect): rect is { top: number; bottom: number; height: number } => !!rect)
    if (rects.length !== draft.length) return
    dragPointer.current = { index, startY: event.clientY, rects }
    setDragState({ index, offsetY: 0, overIndex: index })
    const onMove = (ev: PointerEvent) => {
      const pointer = dragPointer.current
      if (!pointer) return
      const offsetY = ev.clientY - pointer.startY
      let over = pointer.index
      // 越过目标行的「上/下边缘 20px」就换位：比等中点更跟手、更干脆
      for (let i = 0; i < pointer.rects.length; i += 1) {
        if (i === pointer.index) continue
        const rect = pointer.rects[i]
        if (i < pointer.index && ev.clientY < rect.bottom - 20) {
          over = i
          break
        }
        if (i > pointer.index && ev.clientY > rect.top + 20) over = i
      }
      setDragState({ index: pointer.index, offsetY, overIndex: over })
    }
    const finish = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      const pointer = dragPointer.current
      dragPointer.current = null
      setDragState(current => {
        if (current && current.overIndex !== current.index) {
          const key = draft[current.index]?.key
          moveRow(current.index, current.overIndex)
          if (key) {
            setLandedKey(key)
            window.setTimeout(() => setLandedKey(k => (k === key ? null : k)), 260)
          }
        }
        return null
      })
      void pointer
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
  }
  const remove = (index: number) =>
    setDraft(rows => (rows.length <= 1 ? rows : rows.filter((_, i) => i !== index)))
  const addAnchor = (index: number) => {
    const value = (anchorDraft[draft[index]?.key] || '').trim()
    if (!value) return
    const row = draft[index]
    if (row.anchors.length >= 3) {
      toast('骨架一天最多 3 个目的地', 'info')
      return
    }
    if (!row.anchors.includes(value)) update(index, { anchors: [...row.anchors, value] })
    setAnchorDraft(prev => ({ ...prev, [row.key]: '' }))
  }

  const save = async () => {
    if (!tripId || !trip) return
    if (!draft.length) {
      toast('至少保留一天', 'xCircle')
      return
    }
    setSaving(true)
    try {
      const detail = await api.updateSkeleton(tripId, {
        days: draft.map(row => ({
          dayIndex: row.dayIndex,
          date: row.date || null,
          theme: row.theme || null,
          overnight: row.overnight || null,
          anchors: row.anchors,
          requirement: row.requirement || null,
        })),
        note,
      })
      adoptDetail(detail)
      setEditing(false)
      window.requestAnimationFrame(() => cardRef.current?.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' }))
      toast('骨架已更新；确认后开始逐天细化', 'checkCircle')
    } catch (err) {
      toast(err instanceof Error ? err.message : '骨架保存失败', 'xCircle')
    } finally {
      setSaving(false)
    }
  }

  const confirmSkeleton = () => {
    const option =
      options.find(o => /可以|开始|确认|没问题|ok/i.test(o.label)) || options[0]
    if (option) {
      onAnswer(ask.askId || null, [{ questionIndex: 0, optionIds: [option.id], note: '' }], null)
    } else {
      onAnswer(ask.askId || null, [], '可以，开始细化')
    }
  }

  const addDay = () => {
    const destination = newDestination.trim()
    if (!destination) {
      toast('先填目的地', 'info')
      return
    }
    const lastDate = draft[draft.length - 1]?.date
    const date = newDate || (lastDate ? addDays(lastDate, 1) : '')
    setDraft(rows => [
      ...rows,
      {
        key: `new-${Date.now()}`,
        dayIndex: null,
        date,
        theme: `新增 · ${destination}`,
        overnight: '',
        anchors: [destination],
        requirement: newRequirement.trim(),
      },
    ])
    setNewDate('')
    setNewDestination('')
    setNewRequirement('')
    setAdding(false)
  }

  return (
    <div
      ref={cardRef}
      className={`ask-card skeleton-card${editing ? ' editing' : ''}`}
      role="form"
      aria-label="骨架确认"
    >
      <div className="ask-card-head">
        <Icon name="route" />
        <span className="ask-head-title">{ask.intro || '骨架分天确认'}</span>
        <span className="chip chip-primary ask-badge">{editing ? draft.length : trip?.days.length || 0} 天</span>
        {!editing && canEdit && (
          <button type="button" className="sk-edit-pill" onClick={startEdit}>
            <Icon name="edit" /> {answered ? '调整分天' : '编辑分天'}
          </button>
        )}
      </div>

      {/* 键盘/鼠标都走显式按钮（:1471 编辑分天 / 下方 sk-edit-hint），容器不再挂 onClick：
          role=button 会与内部的 input/button 嵌套，非法。 */}
      <div className="skeleton-rows">
        {(editing ? draft : draftFromTrip(trip)).map((row, index) => (
          <div
            className={`skeleton-row${editing ? ' editable' : ''}${
              dragState?.index === index ? ' dragging' : ''
            }${
              dragState && dragState.index !== index && dragState.overIndex === index
                ? dragState.index > index
                  ? ' drop-before'
                  : ' drop-after'
                : ''
            }${landedKey === row.key ? ' landed' : ''}`}
            key={row.key}
            ref={el => {
              rowRefs.current[index] = el
            }}
            style={
              dragState?.index === index
                ? { transform: `translateY(${dragState.offsetY}px)` }
                : undefined
            }
          >
            {editing ? (
              <div className="sk-edit">
                <div className="sk-edit-head">
                  <span
                    className="sk-grip"
                    onPointerDown={event => beginDrag(event, index)}
                    title="按住拖动排序"
                    role="button"
                    tabIndex={0}
                    aria-label={`拖动 Day ${index + 1}`}
                    onKeyDown={event => {
                      if (event.key === 'ArrowUp') moveRow(index, index - 1)
                      if (event.key === 'ArrowDown') moveRow(index, index + 1)
                    }}
                  >
                    <Icon name="grip" />
                  </span>
                  <span className="sk-day">Day {index + 1}</span>
                  <input
                    className="sk-input sk-input-date"
                    type="date"
                    value={row.date}
                    aria-label={`Day ${index + 1} 日期`}
                    onChange={event => update(index, { date: event.target.value })}
                  />
                  <div className="sk-edit-btns">
                    <button
                      type="button"
                      className="sk-icon-btn"
                      aria-label={`上移 Day ${index + 1}`}
                      disabled={index === 0}
                      onClick={() => moveRow(index, index - 1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="sk-icon-btn"
                      aria-label={`下移 Day ${index + 1}`}
                      disabled={index === draft.length - 1}
                      onClick={() => moveRow(index, index + 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="sk-icon-btn sk-del"
                      aria-label={`删除 Day ${index + 1}`}
                      disabled={draft.length <= 1}
                      onClick={() => remove(index)}
                    >
                      <Icon name="x" />
                    </button>
                  </div>
                </div>
                <input
                  className="sk-input sk-input-theme"
                  value={row.theme}
                  placeholder="主题，例如：禾木晨雾 + 短徒步"
                  aria-label={`Day ${index + 1} 主题`}
                  onChange={event => update(index, { theme: event.target.value })}
                />
                <div className="sk-edit-line">
                  <label className="sk-overnight">
                    宿
                    <input
                      className="sk-input"
                      value={row.overnight}
                      placeholder="过夜地，例如：禾木"
                      aria-label={`Day ${index + 1} 过夜地`}
                      onChange={event => update(index, { overnight: event.target.value })}
                    />
                  </label>
                  <div className="sk-anchor-edit">
                    {row.anchors.map(anchor => (
                      <span className="sk-anchor" key={anchor}>
                        {anchor}
                        <button
                          type="button"
                          aria-label={`移除 ${anchor}`}
                          onClick={() => update(index, { anchors: row.anchors.filter(a => a !== anchor) })}
                        >
                          <Icon name="x" />
                        </button>
                      </span>
                    ))}
                    {row.anchors.length < 3 && (
                      <input
                        className="sk-input sk-input-anchor"
                        value={anchorDraft[row.key] || ''}
                        placeholder="+ 加目的地"
                        aria-label={`Day ${index + 1} 加目的地`}
                        onChange={event =>
                          setAnchorDraft(prev => ({ ...prev, [row.key]: event.target.value }))
                        }
                        onKeyDown={event => {
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            addAnchor(index)
                          }
                        }}
                        onBlur={() => addAnchor(index)}
                      />
                    )}
                  </div>
                </div>
                <textarea
                  className="sk-input sk-requirement"
                  rows={1}
                  value={row.requirement}
                  placeholder="这一天想要什么？例如：想睡到自然醒 / 多留点拍照时间 / 不想爬山"
                  aria-label={`Day ${index + 1} 要求`}
                  onChange={event => update(index, { requirement: event.target.value })}
                />
              </div>
            ) : (
              <>
                <span className="sk-day">Day {index + 1}</span>
              <div className="sk-view">
                <div className="sk-view-main">
                  <span className="sk-theme">{row.theme || '待定'}</span>
                  <span className="sk-overnight-label">宿 {row.overnight || '待定'}</span>
                </div>
                <div className="sk-anchors">
                  {row.anchors.map(anchor => (
                    <span className="sk-anchor" key={anchor}>{anchor}</span>
                  ))}
                  {!row.anchors.length && <span className="sk-anchor muted">暂无锚点</span>}
                </div>
                {row.requirement && (
                  <div className="sk-requirement-view">
                    <Icon name="chat" /> {row.requirement}
                  </div>
                )}
              </div>
              </>
            )}
          </div>
        ))}
        {!editing && canEdit && (
          <button type="button" className="sk-edit-hint" onClick={startEdit}>
            <Icon name="edit" /> 点这里拖动 / 删除 / 增加一天 / 写每天的要求
          </button>
        )}
      </div>

      {editing && (
        <>
          {adding ? (
            <div className="sk-add-form">
              <div className="sk-add-title">增加一天</div>
              <div className="sk-add-row">
                <input
                  className="sk-input"
                  type="date"
                  value={newDate}
                  aria-label="新增天的日期"
                  onChange={event => setNewDate(event.target.value)}
                />
                <input
                  className="sk-input"
                  value={newDestination}
                  placeholder="目的地，例如：布尔津"
                  aria-label="新增天的目的地"
                  onChange={event => setNewDestination(event.target.value)}
                />
              </div>
              <textarea
                className="sk-input sk-requirement"
                rows={2}
                value={newRequirement}
                placeholder="这一天的简单需求（可留空）"
                aria-label="新增天的需求"
                onChange={event => setNewRequirement(event.target.value)}
              />
              <div className="sk-add-actions">
                <button type="button" className="btn btn-sm" onClick={() => setAdding(false)}>
                  取消
                </button>
                <button type="button" className="btn btn-primary btn-sm" onClick={addDay}>
                  加入行程
                </button>
              </div>
            </div>
          ) : (
            <button type="button" className="sk-add-day" onClick={() => setAdding(true)}>
              <Icon name="plus" /> 增加一天
            </button>
          )}
          <textarea
            className="sk-input sk-note"
            rows={2}
            value={note}
            placeholder="整体备注（可选）：例如「不想每天开车超过 4 小时」"
            aria-label="骨架整体备注"
            onChange={event => setNote(event.target.value)}
          />
          <div className="sk-edit-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={saving}
              onClick={() => {
                setEditing(false)
                setDraft(trip ? draftFromTrip(trip) : [])
              }}
            >
              取消
            </button>
            <button type="button" className="btn btn-primary" disabled={saving} onClick={save}>
              {saving ? <span className="spinner spinner-sm" /> : <Icon name="check" />} 保存分天
            </button>
          </div>
        </>
      )}

      {!editing && (
        <div className="ask-card-foot">
          {answered ? (
            <>
              <span className="foot-hint">
                {canEdit
                  ? '骨架已确认；改分天后会重新要你确认一次'
                  : '已进入逐天细化，改分天请在对话里说明（我会先做级联影响分析）'}
              </span>
              <div className="sk-confirm-actions">
                {canEdit && (
                  <button type="button" className="btn btn-sm" onClick={startEdit}>
                    <Icon name="edit" /> 调整分天
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              <span className="foot-hint">确认后从 Day 1 开始逐天细化，确定一天再下一天</span>
              <div className="sk-confirm-actions">
                <button type="button" className="btn btn-sm" onClick={startEdit} disabled={readonly}>
                  调整分天
                </button>
                <button
                  type="button"
                  className="btn btn-primary ask-submit"
                  disabled={readonly}
                  onClick={confirmSkeleton}
                >
                  可以，开始细化 <Icon name="arrowUpRight" />
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

interface DraftDay {
  key: string
  dayIndex: number | null
  date: string
  theme: string
  overnight: string
  anchors: string[]
  requirement: string
}

/** 从当前 trip 生成编辑器草稿；每天的要求从 decision_log(replan) 里回读最近一条。 */
function draftFromTrip(trip: Trip | null): DraftDay[] {
  if (!trip) return []
  const requirements = new Map<number, string>()
  for (const entry of trip.decisionLog || []) {
    if (entry.kind !== 'replan' || !entry.dayIndex) continue
    const match = entry.text.match(/^骨架 Day (\d+) 用户要求：(.*)$/)
    if (match) requirements.set(Number(match[1]), match[2])
  }
  return trip.days.map(day => {
    const stay = day.stops.find(stop => stop.activities.some(act => act.type === 'stay'))
    return {
      key: `d${day.dayIndex}`,
      dayIndex: day.dayIndex,
      date: day.date ? day.date.slice(0, 10) : '',
      theme: day.theme || '',
      overnight: day.overnight || (stay ? stay.poi.name.split(' · ').at(-1) || '' : ''),
      anchors: day.stops.map(stop => stop.poi.name),
      requirement: requirements.get(day.dayIndex) || '',
    }
  })
}

function addDays(date: string, days: number): string {
  const value = new Date(`${date.slice(0, 10)}T00:00:00`)
  value.setDate(value.getDate() + days)
  return value.toISOString().slice(0, 10)
}

/** 系统提示行（确认回执 / REST 直改降级 / 定稿）：连续多条折成一组（04 §6）。 */
export function SystemNoteGroup({ items }: { items: { key: string; text: string; at?: string; variant?: string }[] }) {
  const [open, setOpen] = useState(true)
  if (items.length === 0) return null
  if (items.length === 1) {
    return (
      <div className={`system-note${items[0].variant === 'trip_complete' ? ' done' : ''}`} role="status">
        <Icon name={items[0].variant === 'trip_complete' ? 'checkCircle' : 'info'} />
        <span>{items[0].text}</span>
        {items[0].at && <span className="sn-at">{items[0].at}</span>}
      </div>
    )
  }
  const last = items[items.length - 1]
  return (
    <div className={`system-note-group${open ? ' open' : ''}`}>
      <button type="button" className="sng-head" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <Icon name="info" />
        <span>{items.length} 条系统提示</span>
        <span className="sng-last">{last.text}</span>
        <Icon name={open ? 'caretDown' : 'caretRight'} />
      </button>
      {open && (
        <div className="sng-body">
          {items.map(item => (
            <div className="system-note" key={item.key} role="status">
              <Icon name="checkCircle" />
              <span>{item.text}</span>
              {item.at && <span className="sn-at">{item.at}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

const GUIDE_FAIL_LABEL: Record<string, string> = {
  missing_token: '缺分享 token',
  expired_token: '链接已过期',
  login_required: '需要登录',
  anti_crawl: '被平台风控',
  timeout: '超时',
  not_found: '链接失效',
  blocked: '地址被拦截',
  unsupported: '不支持的页面',
  too_large: '页面过大',
  empty: '没有正文',
  http_error: '抓取失败',
  redirect_loop: '跳转异常',
}

/** 攻略解析状态条（03 §7、04 §6）：失败项带「粘贴正文」一等公民入口。 */
export function GuideStatusRow({
  payload,
  onPaste,
}: {
  payload: GuideFetchedPayload
  onPaste: (url?: string) => void
}) {
  const openGuideLinks = useUiStore(s => s.openGuideLinks)
  const readonly = useTripStore(s => s.readonly)
  const failed = payload.failed || []
  const fetched = payload.fetched || []
  const skipped = payload.skipped || []
  const chunks = fetched.reduce((sum, item) => sum + (item.chunkCount || 0), 0)
  if (payload.status === 'started') {
    return (
      <div className="guide-status working">
        <span className="spinner spinner-sm" />
        <span>攻略解析中…（{payload.count || payload.urls?.length || 0} 篇）</span>
      </div>
    )
  }
  if (payload.status === 'pasted') {
    return (
      <div className="guide-status ok">
        <Icon name="checkCircle" />
        <span>{payload.summary || '粘贴的正文已入库'}</span>
      </div>
    )
  }
  if (payload.status === 'failed') {
    return (
      <div className="guide-status failed">
        <Icon name="xCircle" />
        <span>攻略抓取失败：{payload.error || '未知原因'}</span>
      </div>
    )
  }
  return (
    <div className={`guide-status${failed.length ? ' partial' : ' ok'}`}>
      <Icon name={failed.length ? 'warn' : 'checkCircle'} />
      <span>
        {payload.summary || `已读完 ${fetched.length} 篇 · ${chunks} 块素材`}
      </span>
      {skipped.length > 0 && (
        <span className="gs-failed">
          <span className="gs-fail">
            还有 {skipped.length} 条未读（单批上限）
            {!readonly && (
              <button type="button" className="gs-paste" onClick={openGuideLinks}>
                继续发
              </button>
            )}
          </span>
        </span>
      )}
      {failed.length > 0 && (
        <span className="gs-failed">
          {failed.map((item, index) => (
            <span className="gs-fail" key={`${item.url}-${index}`} title={item.message}>
              {GUIDE_FAIL_LABEL[item.reason] || '抓取失败'}
              {item.suggestion === 'paste_text' && (
                <button type="button" className="gs-paste" onClick={() => onPaste(item.url)}>
                  粘贴正文
                </button>
              )}
              {!readonly &&
                (item.reason === 'missing_token' ||
                  item.reason === 'expired_token' ||
                  item.reason === 'login_required') && (
                <button type="button" className="gs-paste" onClick={openGuideLinks}>
                  重新分享
                </button>
              )}
            </span>
          ))}
        </span>
      )}
    </div>
  )
}

/** 当天行程卡（S4 核心交互物，04 §3）。 */
export function DayCard({
  dayIndex,
  superseded,
  onConfirm,
  onEdit,
  onAgentFix,
  onJump,
}: {
  dayIndex: number
  superseded?: boolean
  onConfirm: (dayIndex: number, advance: boolean) => void
  onEdit: (dayIndex: number) => void
  onAgentFix: (dayIndex: number) => void
  onJump?: (dayIndex: number) => void
}) {
  const trip = useTripStore(s => s.trip)
  const derived = useTripStore(s => s.derived)
  const readonly = useTripStore(s => s.readonly)
  const confirming = useTripStore(s => s.confirmingDay[dayIndex])
  const conflict = useTripStore(s => s.confirmErrors[dayIndex])
  const [memoOpen, setMemoOpen] = useState(false)
  const day = trip?.days.find(d => d.dayIndex === dayIndex)
  if (!day) return null
  const status = dayStatusOf(day)
  const meta = DAY_STATUS_META[status]
  const dayDerived = derived?.days.find(d => d.dayIndex === dayIndex)
  const lastUnconfirmed = (trip?.days || []).filter(d => dayStatusOf(d) !== 'confirmed').length <= 1
  const budget = dayBudget(day)
  // 卡片必须按时间读，不能按 stops 数组顺序：增量插入/自动补齐可能让
  // stop 顺序落后于 time_window（例如先插目的地、后插出发地），
  // 这里对展示层做一次稳定排序，避免出现「16:20 → 13:20 → 08:40」。
  const acts = day.stops
    .flatMap(stop => stop.activities.map(act => ({ stop, act })))
    .sort((a, b) =>
      `${a.act.timeWindow?.start || '99:99'}|${a.act.timeWindow?.end || '99:99'}`
        .localeCompare(`${b.act.timeWindow?.start || '99:99'}|${b.act.timeWindow?.end || '99:99'}`),
    )
  const firstStart = acts.length ? acts[0].act.timeWindow?.start : null
  const stay = day.stops.find(stop => stop.activities.some(a => a.type === 'stay'))
  return (
    <div className={`day-card ${meta.cls}${superseded ? ' superseded' : ''}`}>
      <div className="dc-head">
        <button type="button" className="dc-title" onClick={() => onJump?.(dayIndex)} title="定位到地图">
          Day {dayIndex} · {day.theme || '当天安排'}
        </button>
        <span className={`dc-badge ${meta.cls}`}>{meta.label}</span>
      </div>
      <div className="dc-meta">
        {firstStart && <span>🚗 {firstStart} 出发</span>}
        {stay && <span>宿 {shortPoiName(stay.poi.name)}</span>}
        {dayDerived && dayDerived.loadHours > 0 && <span>活动 {dayDerived.loadHours}h</span>}
        {budget > 0 && <span>门票 ¥{budget}/人</span>}
      </div>
      <ol className="dc-stops">
        {acts.slice(0, 8).map(({ act, stop }) => (
          <li key={act.activityId}>
            <span className="dc-time">{act.timeWindow.start}–{act.timeWindow.end}</span>
            <span className="dc-stop-name">{act.title}</span>
            <span className="dc-stop-poi">{shortPoiName(stop.poi.name)}</span>
          </li>
        ))}
      </ol>
      {day.confirmMemo && (
        <div className={`dc-memo${memoOpen ? ' open' : ''}`}>
          <button type="button" className="dc-memo-toggle" onClick={() => setMemoOpen(v => !v)}>
            <Icon name={memoOpen ? 'caretDown' : 'caretRight'} /> 取舍说明
          </button>
          {memoOpen && <div className="dc-memo-body">{day.confirmMemo.replace(/^Day \d+ · /, '')}</div>}
        </div>
      )}
      {conflict && (
        <div className="dc-conflict" role="alert">
          <strong>{conflict.message}</strong>
          <ul>
            {(conflict.conflicts || []).slice(0, 4).map((item, index) => (
              <li key={item.id || index}>{item.message}</li>
            ))}
          </ul>
          <button type="button" className="btn btn-sm" onClick={() => onAgentFix(dayIndex)}>
            让 agent 处理这些冲突
          </button>
        </div>
      )}
      {superseded ? (
        <div className="dc-superseded">已被新版替代</div>
      ) : readonly ? (
        <div className="dc-foot muted">只读分享视图</div>
      ) : status === 'proposed' ? (
        <div className="dc-actions">
          <button
            type="button"
            className="btn btn-primary dc-primary"
            disabled={!!confirming}
            onClick={() => onConfirm(dayIndex, true)}
          >
            {confirming ? <span className="spinner spinner-sm" /> : <Icon name="check" />}
            {lastUnconfirmed ? '✓ 确定，完成规划' : '✓ 确定，继续下一天'}
          </button>
          <button type="button" className="btn btn-sm" disabled={!!confirming} onClick={() => onConfirm(dayIndex, false)}>
            ✓ 只确定这天
          </button>
          <button type="button" className="btn btn-sm dc-edit" onClick={() => onEdit(dayIndex)}>
            继续修改
          </button>
        </div>
      ) : (
        <div className="dc-foot muted">
          {status === 'confirmed' ? '已确认 ✓ 想改点「继续修改」，会重新走确认' : '等待细化'}
        </div>
      )}
    </div>
  )
}

/** 定稿卡（S5，`Trip.status=complete`，04 §5）：预算 / 预订 / 待核实 / 分享。 */
export function FinalCard({ onBooking, onShare }: { onBooking: () => void; onShare: () => void }) {
  const trip = useTripStore(s => s.trip)
  const derived = useTripStore(s => s.derived)
  if (!trip || !derived) return null
  const budget = derived.budgetSummary
  const pending = derived.bookingTimeline.filter(item => item.channelStatus && item.channelStatus !== 'verified')
  const unclear: string[] = []
  for (const day of trip.days) {
    for (const stop of day.stops) {
      if (stop.openingHours && stop.openingHours.status !== 'verified') {
        unclear.push(`${stop.poi.name}的营业时间（来自游记，未核实）`)
      }
      for (const act of stop.activities) {
        if (act.ticket && act.ticket.kind !== 'none' && !act.ticket.sourceRef) {
          unclear.push(`${act.title}的票价/渠道（待核实）`)
        }
      }
    }
  }
  return (
    <div className="final-card">
      <div className="fc-head">
        <span className="fc-icon"><Icon name="checkCircle" /></span>
        <div>
          <div className="fc-title">行程定稿 · {trip.title || '这趟行程'}</div>
          <div className="fc-sub">
            {trip.days.length} 天全部确认 · 终验通过 · {trip.constraints.travelers} 人
          </div>
        </div>
      </div>
      <div className="fc-grid">
        <div className="fc-stat"><strong>¥{Math.round(budget.grandTotal).toLocaleString()}</strong><span>总预算</span></div>
        <div className="fc-stat"><strong>{derived.bookingTimeline.length}</strong><span>待预订项</span></div>
        <div className="fc-stat"><strong>{pending.length}</strong><span>线索级渠道</span></div>
        <div className="fc-stat"><strong>{unclear.length}</strong><span>待核实项</span></div>
      </div>
      {unclear.length > 0 && (
        <div className="fc-unclear">
          <div className="fc-section-title"><Icon name="warn" /> 出发前需要你自己再确认</div>
          <ul>{unclear.slice(0, 6).map((text, index) => <li key={index}>{text}</li>)}</ul>
        </div>
      )}
      {trip.decisionLog && trip.decisionLog.length > 0 && (
        <details className="fc-decisions">
          <summary>这趟我们是怎么决定的（{trip.decisionLog.length} 条）</summary>
          <ul>
            {trip.decisionLog.slice(-12).map(entry => (
              <li key={entry.seq}>
                <span className="fcd-kind">{entry.kind === 'confirm' ? '确认' : entry.kind === 'replan' ? '重规划' : '偏好'}</span>
                {entry.dayIndex ? `Day ${entry.dayIndex} · ` : ''}{entry.text}
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="fc-foot">
        <button type="button" className="btn btn-sm" onClick={onBooking}>
          <Icon name="calendar" /> 预订时间线
        </button>
        <button type="button" className="btn btn-primary btn-sm" onClick={onShare}>
          <Icon name="share" /> 分享行程
        </button>
      </div>
    </div>
  )
}


/** 「住宿 · 禾木」→「禾木」；JS 数组没有 [-1]，这里统一走 at(-1) 并兜底空值。 */
export function shortPoiName(name?: string | null): string {
  if (!name) return ''
  return name.split(' · ').at(-1) || name
}
