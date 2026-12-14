import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link, useNavigate, useParams } from 'react-router-dom'
import type { AskUserAnswer, CandidatePlace, Conflict, ContextTag, MessageSegment } from '../types'
import { useAppStore } from '../stores/appStore'
import { useTripStore } from '../stores/tripStore'
import { useUiStore } from '../stores/uiStore'
import { useMediaQuery } from '../lib/useMediaQuery'
import { toast } from '../lib/toast'
import { classifyFailureCode, failureCopyForCode } from '../lib/failureCopy'
import { Topbar } from '../components/Topbar'
import { DirectoryRail } from '../components/DirectoryRail'
import { ChatDrawer } from '../components/ChatDrawer'
import { ChatDayStrip } from '../components/ChatDayStrip'
// A3 是可选外观：按需加载，避免初始外观也把整块原型打进主包（L5）
const AppleWorkspace = lazy(() =>
  import('../components/AppleWorkspace').then(module => ({ default: module.AppleWorkspace })),
)
import { ChatPane } from '../components/ChatPane'
import { TripPanel } from '../components/TripPanel'
import { MapPane } from '../components/MapPane'
import { Drawers } from '../components/Drawers'
import { PlaceCardHost } from '../components/PlaceCardHost'
import { ItineraryDrawer } from '../components/ItineraryDrawer'
import { ImportDialog } from '../components/ImportDialog'
import { GuideLinksDialog } from '../components/GuideLinksDialog'
import { ThreadPanel } from '../components/ThreadPanel'
import type { MapController } from '../map/controller'
import { Composer, type ComposerHandle } from '../components/Composer'
import { Icon } from '../lib/icons'
import { conflictTypeLabel } from '../lib/icons'
import { shareCurrentTrip } from '../lib/share'
import { exportTripBookImage } from '../lib/exportBook'
import { notifyMiniProgramTrip, hapticTap } from '../platform/shell'
import { runtime } from '../platform/runtime'
import { focusFirst, onMenuKeyDown } from '../lib/a11y'

export function Workbench({ readonly = false, chatOnly = false }: { readonly?: boolean; chatOnly?: boolean }) {
  const { tripId } = useParams<{ tripId: string }>()
  const navigate = useNavigate()
  const mobile = useMediaQuery('(max-width: 767px)')
  const showChatOnly = chatOnly && mobile
  const trip = useTripStore(s => s.trip)
  const derived = useTripStore(s => s.derived)
  const events = useTripStore(s => s.events)
  const loading = useTripStore(s => s.loading)
  const error = useTripStore(s => s.error)
  const sending = useTripStore(s => s.sending)
  const hydrate = useTripStore(s => s.hydrate)
  const sync = useTripStore(s => s.sync)
  const send = useTripStore(s => s.send)
  const config = useAppStore(s => s.config)
  const loadConfig = useAppStore(s => s.loadConfig)
  const model = useUiStore(s => s.model)
  const modelExplicit = useUiStore(s => s.modelExplicit)
  const setModel = useUiStore(s => s.setModel)
  const panelCollapsed = useUiStore(s => s.panelCollapsed)
  const viewMode = useUiStore(s => s.viewMode)
  const setViewMode = useUiStore(s => s.setViewMode)
  const appearance = useUiStore(s => s.appearance)
  const setPanelCollapsed = useUiStore(s => s.setPanelCollapsed)
  const activeDay = useUiStore(s => s.activeDay)
  const selectStop = useUiStore(s => s.selectStop)
  const setActiveDay = useUiStore(s => s.setActiveDay)
  const addContextTag = useUiStore(s => s.addContextTag)
  const clearContextTags = useUiStore(s => s.clearContextTags)
  const composerContext = useUiStore(s => s.composerContext)
  const setComposerPlaceholder = useUiStore(s => s.setComposerPlaceholder)
  const focusComposer = useUiStore(s => s.focusComposer)
  const openDrawer = useUiStore(s => s.openDrawer)
  const openSettings = useUiStore(s => s.openSettings)
  const openStopDetail = useUiStore(s => s.openStopDetail)
  const detailStopId = useUiStore(s => s.detailStopId)
  const theme = useUiStore(s => s.theme)
  const toggleTheme = useUiStore(s => s.toggleTheme)
  const pendingPrompt = useUiStore(s => s.pendingPrompt)
  const consumePendingPrompt = useUiStore(s => s.consumePendingPrompt)
  const mapRef = useRef<MapController | null>(null)
  const composerRef = useRef<ComposerHandle | null>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [mobileMenu, setMobileMenu] = useState(false)
  const [pendingDay, setPendingDay] = useState<number | null>(null)
  const [exportPreview, setExportPreview] = useState<string | null>(null)
  const [planChatOpen, setPlanChatOpen] = useState(false)
  const [bookOpen, setBookOpen] = useState(false)
  const [bookTab, setBookTab] = useState<'plan' | 'map'>('plan')
  const [mapToolsOpen, setMapToolsOpen] = useState(false)
  const [mapChatOpen, setMapChatOpen] = useState(false)
  const [planMapWidth, setPlanMapWidth] = useState(() => {
    try {
      const v = Number(localStorage.getItem('tp_plan_map_w'))
      return v >= 360 && v <= 1400 ? v : 380
    } catch {
      return 380
    }
  })
  const mobileMenuBtnRef = useRef<HTMLButtonElement>(null)
  const mobileMenuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!tripId) return
    useUiStore.setState({ activeDay: 1, mapDay: 1, mobileSheet: 0, selectedStopId: null, selectedActivityId: null, panelCollapsed: false, detailStopId: null, drawer: null })
    void hydrate(tripId, readonly)
  }, [tripId, readonly, hydrate])

  useEffect(() => {
    return () => {
      useTripStore.getState().stop()
    }
  }, [])

  useEffect(() => {
    document.body.classList.add('workbench-page')
    document.body.classList.remove('list-page')
    document.body.classList.toggle('panel-collapsed', panelCollapsed && !mobile)
    return () => {
      document.body.classList.remove('workbench-page', 'panel-collapsed')
    }
  }, [panelCollapsed, mobile])

  useEffect(() => {
    if (trip) document.title = `${trip.title || '行程'} · Trace Planner`
    return () => {
      document.title = 'Trace Planner'
    }
  }, [trip?.title])

  // 小程序 web-view：把当前行程同步给宿主，原生分享/返回时有据可依
  useEffect(() => {
    if (!trip) return
    notifyMiniProgramTrip({
      tripId: trip.tripId,
      title: trip.title || '我的行程',
      path: `/s/${trip.tripId}`,
    })
  }, [trip?.tripId, trip?.title])

  useEffect(() => {
    void loadConfig()
  }, [loadConfig])

  useEffect(() => {
    setPlanChatOpen(false)
    setBookOpen(false)
    setMapToolsOpen(false)
    setMapChatOpen(false)
  }, [viewMode, mobile, tripId])

  useEffect(() => {
    if (!bookOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setBookOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [bookOpen])

  useEffect(() => {
    if (!mapChatOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMapChatOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [mapChatOpen])

  useEffect(() => {
    try {
      localStorage.setItem('tp_plan_map_w', String(planMapWidth))
    } catch {
      /* ignore */
    }
  }, [planMapWidth])

  useEffect(() => {
    if (!config) return
    const group = config.providers.find(p => p.id === model.provider)
    const def = config.defaultModel
    const defGroup = config.providers.find(p => p.id === def.provider)
    const shouldUseDefault =
      (!group || !group.available) ||
      (!modelExplicit && def.provider !== 'mock' && model.provider === 'mock')
    if (shouldUseDefault && defGroup?.available) {
      const m = defGroup.models.find(x => x.id === def.model) || defGroup.models[0]
      if (m) {
        setModel(
          { provider: defGroup.id, model: m.id, name: m.name, providerName: defGroup.provider },
          false,
        )
      }
    }
  }, [config, model.provider, modelExplicit, setModel])

  useEffect(() => {
    const onFocus = () => {
      if (!sending && document.visibilityState === 'visible') void sync()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    document.addEventListener('tp:appstate', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
      document.removeEventListener('tp:appstate', onFocus)
    }
  }, [sending, sync])

  // body class for panel offset
  useEffect(() => {
    document.body.classList.toggle('panel-collapsed', panelCollapsed && !mobile)
  }, [panelCollapsed, mobile])

  const findAsk = useCallback(
    (askId: string | null) => {
      const asks = events.filter(e => e.type === 'ask_user')
      if (!askId) return asks[asks.length - 1]?.payload
      return asks.find(e => (e.payload.askId || e.turnId) === askId)?.payload
    },
    [events],
  )

  const sendText = useCallback(
    (text: string, extra?: Partial<Parameters<typeof send>[0]>, tagsOverride?: ContextTag[]) => {
      if (!text.trim() || sending) return
      const tags = tagsOverride ?? [...composerContext]
      const taggedDay = tags.find(t => t.dayIndex)?.dayIndex ?? null
      setPendingDay(taggedDay)
      clearContextTags()
      setComposerPlaceholder('对整个行程说话，或用「改这里」定位到某个节点…')
      void send({
        content: text.trim(),
        contextTags: tags,
        model: { provider: model.provider, model: model.model },
        ...extra,
      })
    },
    [sending, composerContext, clearContextTags, setComposerPlaceholder, send, model],
  )

  // 「按住说」/规划面板把首条指令放进 store；行程 hydrate 完成后在这里发送。
  useEffect(() => {
    if (!chatOnly || !pendingPrompt || !trip || loading || sending || readonly) return
    const prompt = consumePendingPrompt(trip.tripId)
    if (prompt) sendText(prompt)
  }, [chatOnly, pendingPrompt, trip, loading, sending, readonly, consumePendingPrompt, sendText])

  // 本轮高亮集合 + 候选点（mindtrip/06 §3、§4.3）：都从最新一条 assistant turn 派生。
  const latestAssistantKey = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i]
      if (event.type !== 'message') continue
      if (event.payload?.role !== 'assistant') continue
      if (!Array.isArray(event.payload?.segments)) continue
      return `${event.turnId || 'turn'}:${event.seq}`
    }
    return ''
  }, [events])

  useEffect(() => {
    if (!latestAssistantKey) return
    const event = [...events].reverse().find(item => `${item.turnId || 'turn'}:${item.seq}` === latestAssistantKey)
    if (!event) return
    const segments = (event.payload?.segments || []) as MessageSegment[]
    const places = segments.filter((segment): segment is Extract<MessageSegment, { type: 'place' }> => segment.type === 'place')
    const turnId = event.turnId || `seq-${event.seq}`
    const ui = useUiStore.getState()
    const highlighted = places.filter(place => !place.missing)
    ui.setHighlight(turnId, highlighted.map(place => place.poiId))
    // 本轮点如果都不在当前 Day，自动切到「全部」，否则高亮集合看不见
    const currentDay = ui.mapDay
    if (currentDay !== 'all' && highlighted.length > 0 && !highlighted.some(place => place.dayIndex === currentDay)) {
      ui.setMapDay('all')
    }
    const candidates: CandidatePlace[] = places
      // 已在行程的点由行程层渲染（编号 marker），候选层只保留「未加入」的
      .filter(place => !place.missing && place.hasCoords && !place.added)
      .map(place => ({
        poiId: place.poiId,
        name: place.fullName || place.name,
        category: place.category,
        lat: place.lat ?? null,
        lng: place.lng ?? null,
        city: place.city ?? null,
        address: place.address ?? null,
        source: 'chat',
        added: place.added,
        stopId: place.stopId ?? null,
        dayIndex: place.dayIndex ?? null,
      }))
    const keepPrevious = ui.keepPreviousCandidates
    const existing = ui.candidates
    const preserved = keepPrevious ? existing : existing.filter(item => item.source !== 'chat')
    ui.setCandidates([...preserved, ...candidates])
  }, [latestAssistantKey, events])

  // S1.5 景点确认：候选池上图（只上有高德 POI 的点；它们不是行程 marker，
  // 也不参与按天过滤）。进入骨架/逐天后自动撤掉，避免和行程点混在一起。
  const spotCandidates = trip?.spotCandidates
  const spotStageActive = !!spotCandidates?.length && (trip?.days.length || 0) === 0
  useEffect(() => {
    const ui = useUiStore.getState()
    if (!spotStageActive) {
      if (ui.candidates.some(item => item.source === 'spots')) {
        ui.setCandidates(ui.candidates.filter(item => item.source !== 'spots'))
      }
      return
    }
    const mapped: CandidatePlace[] = (spotCandidates || [])
      .filter(candidate => candidate.amapPoiId && candidate.lng != null && candidate.lat != null)
      .map(candidate => ({
        poiId: candidate.amapPoiId as string,
        name: candidate.name,
        category: 'sight',
        lat: candidate.lat ?? null,
        lng: candidate.lng ?? null,
        city: candidate.city ?? null,
        address: null,
        source: 'spots',
        added: false,
      }))
    const others = ui.candidates.filter(item => item.source !== 'spots')
    ui.setCandidates([...others, ...mapped])
  }, [spotStageActive, spotCandidates])

  // 抽屉 / 浮卡 / 导入的键盘约定：I 打开行程，Esc 逐层关闭
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const typing =
        !!target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      if (typing) return
      if (event.key === 'Escape') {
        const ui = useUiStore.getState()
        if (ui.placeCard) ui.closePlace()
        else if (ui.guideLinksOpen) ui.closeGuideLinks()
        else if (ui.importOpen) ui.closeImport()
        else if (ui.threadsOpen) ui.closeThreads()
        else if (ui.itineraryOpen) ui.closeItinerary()
        return
      }
      if (event.key === 'i' || event.key === 'I') {
        event.preventDefault()
        useUiStore.getState().itineraryOpen
          ? useUiStore.getState().closeItinerary()
          : useUiStore.getState().openItinerary()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    if (!sending && pendingDay != null) {
      const id = window.setTimeout(() => setPendingDay(null), 900)
      return () => window.clearTimeout(id)
    }
  }, [sending, pendingDay])

  const onSend = (text: string) => {
    if (readonly) return
    sendText(text)
  }

  const onAskAnswer = (askId: string | null, answers: AskUserAnswer[], freeText: string | null) => {
    if (readonly) return
    const ask = findAsk(askId)
    const parts: string[] = []
    if (freeText) parts.push(freeText)
    for (const a of answers) {
      const q = ask?.questions?.[a.questionIndex]
      const title = q?.question || '问题'
      const labels = a.optionIds.map((id: string) => q?.options?.find((o: any) => o.id === id)?.label || id)
      if (labels.length) parts.push(`${title}：${labels.join('、')}`)
      // 用户自己填的内容单独标出来，模型能分清「选了选项」和「自己写的值」
      if (a.freeText) parts.push(`${title}：自己填 ${a.freeText}`)
      // 城市/日期选择器填的值单独标出，模型能区分「选了选项」和「填了具体值」
      if (a.value) parts.push(`${title}：${a.value}`)
      // 未选的题显式写成「跳过」，否则模型会把「用户跳过」误当成「没问过」（02 §4.2）
      if (!labels.length && !a.freeText && !a.value) parts.push(`${title}：（跳过，按默认）`)
      if (a.note) parts.push(`备注：${a.note}`)
    }
    const content = parts.length ? `（回答提问）${parts.join('；')}` : '（已回答提问）'
    sendText(content, { askAnswers: answers, askId })
  }

  const onConflictChoice = (conflict: Conflict, label: string) => {
    if (readonly) return
    const tag: ContextTag = {
      kind: 'conflict',
      id: conflict.id || conflict.type,
      label: `冲突 · ${conflictTypeLabel[conflict.type] || conflict.type}`,
      dayIndex: conflict.dayIndex,
    }
    sendText(label, undefined, [...composerContext, tag])
    if (mobile && tripId) navigate(`/t/${tripId}/chat`)
  }

  const onSlash = (command: string) => {
    if (command === '/booking') {
      openDrawer('booking')
      return true
    }
    if (command === '/conflicts') {
      openDrawer('conflict')
      return true
    }
    if (command === '/history' || command === '/versions') {
      openDrawer('version')
      return true
    }
    if (command === '/replan') {
      if (!composerContext.length) {
        toast('先点卡片上的「改这里」选择一个节点，再输入想怎么改', 'info')
      } else {
        focusComposer()
      }
      return true
    }
    return false
  }

  const onEditStop = (stopId: string, dayIndex: number) => {
    if (readonly) return
    const found = findStopById(trip, stopId)
    if (!found) return
    const label = `${found.poi.name.split(' · ')[0]} · Day ${dayIndex}`
    addContextTag({ kind: 'stop', id: stopId, label, dayIndex })
    setComposerPlaceholder(`说说想怎么改「${found.poi.name.split(' · ')[0]}」…`)
    focusComposer()
    if (mobile && tripId) navigate(`/t/${tripId}/chat`)
  }

  /** 需求 3：点卡片项只定位地图，不弹详情。 */
  const onSelectCard = (stopId: string, activityId: string, dayIndex: number) => {
    selectStop(stopId, activityId, dayIndex)
    mapRef.current?.selectStop(stopId)
    mapRef.current?.centerOn(stopId)
  }

  /**
   * 卡片内的「详情」入口：卡片本身就是地点（docs/07 §3）。
   * 把这张卡作为详情上下文，概览段会高亮它；地图同步定位。
   */
  const onOpenCardDetail = (stopId: string, activityId: string, dayIndex: number) => {
    selectStop(stopId, activityId, dayIndex)
    mapRef.current?.selectStop(stopId)
    mapRef.current?.centerOn(stopId)
    openStopDetail(stopId, { tab: 'overview', dayIndex, activityId })
  }

  /** 「改这里」挂被点的那张卡片，而不是整段 stop。 */
  const onEditActivity = (stopId: string, activityId: string, dayIndex: number) => {
    if (readonly) return
    const found = findActivityById(trip, stopId, activityId)
    if (!found) return
    const label = `${found.activity.title} · Day ${dayIndex}`
    addContextTag({ kind: 'activity', id: activityId, label, dayIndex })
    setComposerPlaceholder(`说说想怎么改「${found.activity.title}」…`)
    focusComposer()
    if (mobile && tripId) navigate(`/t/${tripId}/chat`)
  }

  /** 需求 3：点地图 marker 才打开详情（一跳直达，docs/07 §5）。 */
  const onMarkerClick = (stopId: string, dayIndex: number) => {
    if (!mobile) setPanelCollapsed(false)
    setActiveDay(dayIndex, true)
    mapRef.current?.selectStop(stopId)
    mapRef.current?.centerOn(stopId)
    openStopDetail(stopId, { tab: 'overview', dayIndex, activityId: null })
  }

  const onBlankClick = () => {
    if (detailStopId) return // 详情打开时点空白不动选择，避免误触
    selectStop(null)
    mapRef.current?.clearSelection()
  }

  const onJumpConflict = (conflict: Conflict) => {
    if (conflict.dayIndex) {
      setPanelCollapsed(false)
      setActiveDay(conflict.dayIndex, true)
      if (conflict.stopId) {
        selectStop(conflict.stopId, conflict.activityId || null, conflict.dayIndex)
        window.setTimeout(() => {
          mapRef.current?.centerOn(conflict.stopId!)
          mapRef.current?.selectStop(conflict.stopId!)
        }, 180)
      }
    }
  }

  const onShare = () => {
    if (!trip) return
    hapticTap()
    void shareCurrentTrip(trip)
  }

  // ---- 渐进式规划：当天行程卡的三条路径（04 §3） ----
  const onConfirmDay = (dayIndex: number, advance: boolean) => {
    if (readonly) return
    void useTripStore
      .getState()
      .confirmDay(dayIndex, advance)
      .then(result => {
        if (!result) return
        if (result.tripStatus === 'complete') {
          toast('全部天已确认，行程定稿 ✓', 'checkCircle')
        } else if (result.autoAdvance) {
          toast(advance ? `Day ${dayIndex} 已确认，正在规划下一天…` : `Day ${dayIndex} 已确认`, 'checkCircle')
        } else {
          toast(`Day ${dayIndex} 已确认`, 'checkCircle')
        }
        setActiveDay(dayIndex, false)
      })
  }

  const onEditDay = (dayIndex: number) => {
    if (readonly) return
    const day = trip?.days.find(d => d.dayIndex === dayIndex)
    const status = day?.status || 'confirmed'
    addContextTag({
      kind: 'day',
      id: null,
      label: `Day ${dayIndex}（${status === 'confirmed' ? '已确认' : '待确认'}）`,
      dayIndex,
    })
    setComposerPlaceholder(`说说 Day ${dayIndex} 想怎么改…`)
    if (status === 'confirmed') {
      toast('这是在改已确认的天：改完会重新要求确认', 'info')
    }
    focusComposer()
    if (mobile && tripId) navigate(`/t/${tripId}/chat`)
  }

  const onAgentFix = (dayIndex: number) => {
    if (readonly) return
    addContextTag({ kind: 'day', id: null, label: `Day ${dayIndex} 校验冲突`, dayIndex })
    sendText(`Day ${dayIndex} 的校验没通过，请按规则处理这些冲突（机械可修的自动修，涉取舍的问我）。`)
  }

  const onJumpDay = (dayIndex: number) => {
    if (!mobile) setPanelCollapsed(false)
    setActiveDay(dayIndex, true)
    useUiStore.getState().setMapDay(dayIndex)
  }

  const onPasteGuide = () => {
    useUiStore.getState().setPasteMode(true)
    focusComposer()
    if (mobile && tripId) navigate(`/t/${tripId}/chat`)
  }

  /**
   * 导出长图。
   * 桌面直接下载；手机 / App / 微信里改成预览，让用户长按保存或截图 ——
   * WebView 没有下载目录，a[download] 在 iOS 与微信里都不可靠。
   */
  const onExport = async () => {
    if (!trip) return
    if (useAppStore.getState().clientConfig?.flags.exportBook === false) {
      toast('导出长图已由服务端配置关闭', 'info')
      return
    }
    const mobileSurface = mobile || runtime.isMobileShell || runtime.isWeChat
    try {
      // 独立离屏行程书：全天展开、无 sticky / safe-area / 滚动容器（H3）
      const dataUrl = await exportTripBookImage(trip, {
        shareUrl: runtime.shareUrl(`/s/${trip.tripId}`) || undefined,
      })
      if (mobileSurface) {
        setExportPreview(dataUrl)
        hapticTap('medium')
        toast('长按图片可保存到相册', 'info')
        return
      }
      const a = document.createElement('a')
      a.download = `${trip.title || '行程'}.png`
      a.href = dataUrl
      a.click()
      toast('长图已导出')
    } catch (err) {
      console.error('[export] 长图生成失败', err)
      const copy = failureCopyForCode(classifyFailureCode(err))
      toast(`${copy.title} · ${copy.next}`, 'xCircle')
    }
  }

  const closeMobileMenu = (returnFocus = false) => {
    setMobileMenu(false)
    if (returnFocus) mobileMenuBtnRef.current?.focus()
  }
  const planMode = viewMode === 'both'

  const onStartChat = () => {
    if (readonly) return
    if (mobile && tripId) {
      navigate(`/t/${tripId}/chat`)
      return
    }
    if (planMode) setPlanChatOpen(true)
    else setViewMode('chat')
  }

  /** 对话模式的「行程书」：桌面开侧页；移动跳到行程书 Tab。 */
  const openBook = () => {
    if (readonly) return
    if (mobile) {
      setViewMode('both')
      if (tripId) navigate(`/t/${tripId}`)
      return
    }
    setBookTab('plan')
    setBookOpen(true)
  }

  /** 文档 / 地图之间的拖拽条：向左拖地图变宽；最大值只受文档最小可读宽度限制。 */
  const maxPlanMapWidth = () => {
    const bodyWidth = bodyRef.current?.clientWidth || window.innerWidth
    return Math.max(360, bodyWidth - 9 - 360)
  }

  const onPlanSplitterDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    const startX = event.clientX
    const startW = planMapWidth
    const splitterEl = event.currentTarget
    try {
      splitterEl.setPointerCapture(event.pointerId)
    } catch {
      /* ignore */
    }
    document.body.classList.add('col-resizing')
    const move = (ev: PointerEvent) => {
      const next = Math.min(maxPlanMapWidth(), Math.max(360, Math.round(startW - (ev.clientX - startX))))
      setPlanMapWidth(next)
    }
    const up = () => {
      try {
        splitterEl.releasePointerCapture(event.pointerId)
      } catch {
        /* ignore */
      }
      document.body.classList.remove('col-resizing')
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const mobileMenuNode = mobileMenu && (
    <>
      <div className="menu-scrim" role="presentation" onClick={() => closeMobileMenu()} />
      <div
        className="menu open mobile-menu"
        role="menu"
        aria-label="主菜单"
        ref={mobileMenuRef}
        onKeyDown={event => onMenuKeyDown(event, () => closeMobileMenu(true))}
      >
        <button role="menuitem" className="menu-item" type="button" onClick={() => { closeMobileMenu(); onShare() }}>
          <Icon name="share" /> 分享行程
        </button>
        {!showChatOnly && (
          <button role="menuitem" className="menu-item" type="button" onClick={() => { closeMobileMenu(); void onExport() }}>
            <Icon name="download" /> 导出行程长图
          </button>
        )}
        <div className="menu-sep" />
        {!showChatOnly && !readonly && (
          <button role="menuitem" className="menu-item" type="button" onClick={() => { closeMobileMenu(); navigate(`/t/${tripId}`) }}>
            <Icon name="map" /> 回到地图
          </button>
        )}
        <button role="menuitem" className="menu-item" type="button" onClick={() => { closeMobileMenu(); useUiStore.getState().openItinerary() }}>
          <Icon name="route" /> 行程文档
        </button>
        {!readonly && (
          <button role="menuitem" className="menu-item" type="button" onClick={() => { closeMobileMenu(); useUiStore.getState().openImport() }}>
            <Icon name="download" /> 导入链接 / 截图
          </button>
        )}
        {!readonly && (
          <button role="menuitem" className="menu-item" type="button" onClick={() => { closeMobileMenu(); useUiStore.getState().openThreads() }}>
            <Icon name="chat" /> 同行人评论
          </button>
        )}
        <button role="menuitem" className="menu-item" type="button" onClick={() => { closeMobileMenu(); openDrawer('version') }}>
          <Icon name="history" /> 版本历史
        </button>
        <button role="menuitem" className="menu-item" type="button" onClick={() => { closeMobileMenu(); openDrawer('booking') }}>
          <Icon name="calendar" /> 预订提醒
        </button>
        <button role="menuitem" className="menu-item" type="button" onClick={() => { closeMobileMenu(); openDrawer('conflict') }}>
          <Icon name="warn" /> 校验冲突
        </button>
        <div className="menu-sep" />
        <button role="menuitem" className="menu-item" type="button" onClick={() => { closeMobileMenu(); openSettings() }}>
          <Icon name="settings" /> 接入与设置
        </button>
        <button role="menuitem" className="menu-item" type="button" onClick={() => { closeMobileMenu(); toggleTheme() }}>
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} /> 切换主题
        </button>
        <Link role="menuitem" className="menu-item" to="/" onClick={() => closeMobileMenu()}>
          <Icon name="route" /> 行程列表
        </Link>
      </div>
    </>
  )

  // V6：数据到达后首屏骨架淡出、内容淡入（--dur-base 交叉淡入）
  const sawFirstLoad = useRef(false)
  const [skeletonExiting, setSkeletonExiting] = useState(false)
  useLayoutEffect(() => {
    if (loading && !trip) {
      sawFirstLoad.current = true
      return
    }
    if (!sawFirstLoad.current || !trip) return
    sawFirstLoad.current = false
    setSkeletonExiting(true)
  }, [loading, trip])
  // 退场计时单独放一个 effect：数据到达后 trip 继续更新不会误清掉定时器
  useEffect(() => {
    if (!skeletonExiting) return
    const id = window.setTimeout(() => setSkeletonExiting(false), 200)
    return () => window.clearTimeout(id)
  }, [skeletonExiting])

  const firstSkeleton = (
    <div className="wb-first-skeleton">
      <div className="wbfs-map" aria-hidden="true">
        <span className="wbfs-sweep" />
        <span className="wbfs-map-label">地图加载中…</span>
      </div>
      <div className="wbfs-panel" aria-hidden="true">
        <div className="wbfs-day" />
        <div className="wbfs-stats"><i /><i /><i /></div>
        {[0, 1, 2].map(index => (
          <div className="skeleton-row wbfs-card" key={index}>
            <i />
            <i />
            <i />
          </div>
        ))}
      </div>
    </div>
  )
  const skeletonExitOverlay = skeletonExiting
    ? createPortal(
        <div className="wb-first-skeleton-overlay" aria-hidden="true">{firstSkeleton}</div>,
        document.body,
      )
    : null

  if (loading && !trip) {
    // 首屏直出骨架：顶栏 + 地图占位 + 卡片骨架，不再是一整页 spinner（M1）
    return (
      <div className="workbench" aria-busy="true">
        <Topbar readonly={readonly} onExport={onExport} onMobileMenu={() => setMobileMenu(v => !v)} menuButtonRef={mobileMenuBtnRef} />
        {firstSkeleton}
      </div>
    )
  }

  if (error || !trip) {
    return (
      <div className="workbench">
        <div className="wb-error">
          <span className="we-icon"><Icon name="warn" /></span>
          <h2>没找到这份行程</h2>
          <p>{error || '链接可能已失效，或行程已被删除。'}</p>
          <Link className="btn btn-primary" to="/">返回行程列表</Link>
        </div>
      </div>
    )
  }

  const chat = (
    <ChatPane
      composerRef={composerRef}
      onSend={onSend}
      onAskAnswer={onAskAnswer}
      onSlash={onSlash}
      onConfirmDay={onConfirmDay}
      onEditDay={onEditDay}
      onAgentFix={onAgentFix}
      onJumpDay={onJumpDay}
      onShare={onShare}
      onPaste={onPasteGuide}
    />
  )

  // 行程书模式：线程进右侧抽屉，输入统一在底部指令栏。
  const chatThread = (
    <ChatPane
      composerRef={composerRef}
      threadOnly
      onSend={onSend}
      onAskAnswer={onAskAnswer}
      onSlash={onSlash}
      onConfirmDay={onConfirmDay}
      onEditDay={onEditDay}
      onAgentFix={onAgentFix}
      onJumpDay={onJumpDay}
      onShare={onShare}
      onPaste={onPasteGuide}
    />
  )

  const onSendPlan = (text: string) => {
    if (readonly) return
    setPlanChatOpen(true)
    onSend(text)
  }

  const chatBook = !mobile && bookOpen ? (
    <aside className="chat-book-panel" role="dialog" aria-modal="false" aria-label="行程书">
      <div className="cbp-head">
        <span className="cbp-title">
          <Icon name="panelRight" />
          行程书
        </span>
        <div className="cbp-tabs" role="tablist" aria-label="行程书视图">
          <button type="button" role="tab" aria-selected={bookTab === 'plan'} onClick={() => setBookTab('plan')}>
            行程
          </button>
          <button type="button" role="tab" aria-selected={bookTab === 'map'} onClick={() => setBookTab('map')}>
            地图
          </button>
        </div>
        <button className="icon-btn sm" type="button" aria-label="关闭行程书" title="关闭（Esc）" onClick={() => setBookOpen(false)}>
          <Icon name="x" />
        </button>
      </div>
      <div className="cbp-body">
        {bookTab === 'plan' ? (
          <div className="cbp-plan">
            <ChatDayStrip compact />
            <TripPanel
              mobile={false}
              docMode
              onStartChat={() => {
                setBookOpen(false)
                composerRef.current?.focus()
              }}
              onEditStop={onEditStop}
              onEditActivity={onEditActivity}
              onSelectCard={onSelectCard}
              onOpenCardDetail={onOpenCardDetail}
              onConflictChoice={onConflictChoice}
              onOpenConflicts={() => openDrawer('conflict')}
              pendingDay={pendingDay}
            />
          </div>
        ) : (
          <MapPane
            compact
            rightInset={0}
            mapRef={mapRef}
            onMarkerClick={onMarkerClick}
            onBlankClick={onBlankClick}
          />
        )}
      </div>
    </aside>
  ) : null

  if (appearance === 'apple') {
    return (
      <div className={`workbench${skeletonExiting ? ' wb-content-in' : ''}`} data-appearance="apple">
        {skeletonExitOverlay}
        <Topbar readonly={readonly} onExport={onExport} onMobileMenu={() => setMobileMenu(v => !v)} menuButtonRef={mobileMenuBtnRef} />
        <Suspense fallback={<div className="wb-loading"><span className="spinner" /><span>正在加载外观…</span></div>}>
          <AppleWorkspace
            readonly={readonly}
            mobile={mobile}
            chat={chat}
            mapRef={mapRef}
            onEditStop={onEditStop}
            onEditActivity={onEditActivity}
            onConfirmDay={onConfirmDay}
            onOpenConflicts={() => openDrawer('conflict')}
          />
        </Suspense>
        <Drawers onJump={onJumpConflict} onConflictChoice={onConflictChoice} />
        <PlaceCardHost />
        <ItineraryDrawer />
        <ImportDialog />
        <GuideLinksDialog onSend={text => sendText(text)} />
        <ThreadPanel />
        {mobileMenuNode}
      </div>
    )
  }

  if (showChatOnly) {
    return (
      <div className={`workbench mobile-chat-shell${skeletonExiting ? ' wb-content-in' : ''}`}>
        {skeletonExitOverlay}
        <Topbar readonly={readonly} onExport={onExport} onMobileMenu={() => setMobileMenu(v => !v)} menuButtonRef={mobileMenuBtnRef} />
        <main className="mobile-chat-page">
          <ChatDayStrip compact onOpenBook={openBook} />
          {chat}
        </main>
        <Drawers onJump={onJumpConflict} onConflictChoice={onConflictChoice} />
        <PlaceCardHost />
        <ItineraryDrawer />
        <ImportDialog />
        <GuideLinksDialog onSend={text => sendText(text)} />
        <ThreadPanel />
        {mobileMenuNode}
      </div>
    )
  }

  return (
    <div className={`workbench${planMode ? ' plan-mode' : ''}${!planMode && panelCollapsed && !mobile ? ' panel-collapsed' : ''}${skeletonExiting ? ' wb-content-in' : ''}`}>
      {skeletonExitOverlay}
      <Topbar readonly={readonly} onExport={onExport} onMobileMenu={() => setMobileMenu(v => !v)} />
      <div className="wb-shell">
        {planMode && <DirectoryRail />}
        <div className="wb-main">
          {planMode ? (
            mobile ? (
              <main className="wb-body plan-body mobile-plan" ref={bodyRef}>
                <div className="mobile-plan-doc">
                  <TripPanel
                    mobile
                    onStartChat={onStartChat}
                    onEditStop={onEditStop}
                    onEditActivity={onEditActivity}
                    onSelectCard={onSelectCard}
                    onOpenCardDetail={onOpenCardDetail}
                    onConflictChoice={onConflictChoice}
                    onOpenConflicts={() => openDrawer('conflict')}
                    pendingDay={pendingDay}
                  />
                </div>
                {!readonly && (
                  <div className="mobile-plan-command">
                    <button type="button" onClick={() => tripId && navigate(`/t/${tripId}/chat`)}>
                      <Icon name="sparkle" />
                      <span>对这份行程说点什么…</span>
                      <Icon name="chevronRight" />
                    </button>
                  </div>
                )}
              </main>
            ) : (
              <main className="wb-body plan-body" ref={bodyRef}>
                <div className="plan-doc-col">
                  <TripPanel
                    mobile={false}
                    docMode
                    onStartChat={onStartChat}
                    onEditStop={onEditStop}
                    onEditActivity={onEditActivity}
                    onSelectCard={onSelectCard}
                    onOpenCardDetail={onOpenCardDetail}
                    onConflictChoice={onConflictChoice}
                    onOpenConflicts={() => openDrawer('conflict')}
                    pendingDay={pendingDay}
                  />
                </div>
                <div
                  className="plan-splitter"
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="调整宽度：向左地图更宽，向右文档更宽；双击复位"
                  aria-valuemin={360}
                  aria-valuemax={1400}
                  aria-valuenow={planMapWidth}
                  title="拖动调整宽度：向左地图更宽，向右文档更宽；双击复位"
                  tabIndex={0}
                  onPointerDown={onPlanSplitterDown}
                  onDoubleClick={() => setPlanMapWidth(380)}
                  onKeyDown={event => {
                    if (event.key === 'ArrowLeft') setPlanMapWidth(w => Math.min(maxPlanMapWidth(), w + 24))
                    if (event.key === 'ArrowRight') setPlanMapWidth(w => Math.max(360, w - 24))
                  }}
                />
                <div className="plan-map-col" style={{ flex: `0 0 ${planMapWidth}px` }}>
                  <MapPane
                    compact
                    rightInset={0}
                    mapRef={mapRef}
                    onMarkerClick={onMarkerClick}
                    onBlankClick={onBlankClick}
                  />
                </div>
                {planChatOpen && (
                  <ChatDrawer open onClose={() => setPlanChatOpen(false)}>
                    {chatThread}
                  </ChatDrawer>
                )}
              </main>
            )
          ) : (
            <main className={`wb-body mode-${viewMode}${bookOpen ? ' with-book' : ''}${viewMode === 'map' && mapToolsOpen ? ' map-tools-open' : ''}`} ref={bodyRef}>
              {viewMode === 'chat' ? (
                <>
                  <div className="chat-mode-col">
                    <ChatDayStrip onOpenBook={openBook} />
                    {chat}
                  </div>
                  {chatBook}
                </>
              ) : !mobile && viewMode === 'map' ? (
                <>
                  <div className={`map-mode-panel${panelCollapsed ? ' collapsed' : ''}`}>
                    <TripPanel
                      mobile={false}
                      onStartChat={onStartChat}
                      onEditStop={onEditStop}
                      onEditActivity={onEditActivity}
                      onSelectCard={onSelectCard}
                      onOpenCardDetail={onOpenCardDetail}
                      onConflictChoice={onConflictChoice}
                      onOpenConflicts={() => openDrawer('conflict')}
                      pendingDay={pendingDay}
                    />
                  </div>
                  <MapPane
                    rightInset={0}
                    mapRef={mapRef}
                    onMarkerClick={onMarkerClick}
                    onBlankClick={onBlankClick}
                  />
                  {!mapChatOpen && (
                    <button className="map-chat-fab" type="button" onClick={() => setMapChatOpen(true)}>
                      <Icon name="chat" />
                      问问 Trace
                    </button>
                  )}
                  {mapChatOpen && (
                    <aside className="map-chat-panel" role="dialog" aria-modal="false" aria-label="与 Trace 对话">
                      <div className="map-chat-head">
                        <span><Icon name="sparkle" /> 问问 Trace</span>
                        <button className="icon-btn sm" type="button" aria-label="关闭对话" onClick={() => setMapChatOpen(false)}>
                          <Icon name="x" />
                        </button>
                      </div>
                      <div className="map-chat-body">{chat}</div>
                    </aside>
                  )}
                </>
              ) : (
                <>
                  <MapPane
                    mapRef={mapRef}
                    onMarkerClick={onMarkerClick}
                    onBlankClick={onBlankClick}
                  >
                    <TripPanel
                      mobile={mobile}
                      onStartChat={onStartChat}
                      onEditStop={onEditStop}
                      onEditActivity={onEditActivity}
                      onSelectCard={onSelectCard}
                      onOpenCardDetail={onOpenCardDetail}
                      onConflictChoice={onConflictChoice}
                      onOpenConflicts={() => openDrawer('conflict')}
                      pendingDay={pendingDay}
                    />
                  </MapPane>
                  {mobile && viewMode === 'map' && (
                    <button
                      className="map-tools-fab"
                      type="button"
                      aria-expanded={mapToolsOpen}
                      onClick={() => setMapToolsOpen(v => !v)}
                    >
                      <Icon name={mapToolsOpen ? 'x' : 'layers'} />
                      {mapToolsOpen ? '收起' : '工具'}
                    </button>
                  )}
                </>
              )}
            </main>
          )}

          {planMode && (
            <div className="plan-command">
              <button
                type="button"
                className="plan-chat-btn"
                aria-expanded={planChatOpen}
                onClick={() => setPlanChatOpen(v => !v)}
                title="打开对话（Esc 关闭）"
              >
                <Icon name="chat" />
                对话
              </button>
              <Composer ref={composerRef} onSend={onSendPlan} onSlash={onSlash} />
            </div>
          )}
        </div>
      </div>

      <Drawers onJump={onJumpConflict} onConflictChoice={onConflictChoice} />
      <PlaceCardHost />
      <ItineraryDrawer />
      <ImportDialog />
      <GuideLinksDialog onSend={text => sendText(text)} />
      <ThreadPanel />

      {mobileMenuNode}

      {exportPreview && (
        <div className="export-preview-scrim" role="dialog" aria-modal="true" aria-label="行程长图" onClick={() => setExportPreview(null)}>
          <div className="export-preview" onClick={event => event.stopPropagation()}>
            <div className="ep-head">
              <strong>行程长图</strong>
              <button className="icon-btn" type="button" aria-label="关闭" onClick={() => setExportPreview(null)}>
                <Icon name="x" />
              </button>
            </div>
            <div className="ep-body">
              <img src={exportPreview} alt="行程长图预览" />
            </div>
            <div className="ep-tip">长按图片保存到相册，或直接截图分享</div>
          </div>
        </div>
      )}
    </div>
  )
}

function findStopById(trip: ReturnType<typeof useTripStore.getState>['trip'], stopId: string) {
  if (!trip) return null
  for (const day of trip.days) {
    for (const stop of day.stops) if (stop.stopId === stopId) return stop
  }
  return null
}

function findActivityById(
  trip: ReturnType<typeof useTripStore.getState>['trip'],
  stopId: string,
  activityId: string,
) {
  const stop = findStopById(trip, stopId)
  const activity = stop?.activities.find(a => a.activityId === activityId)
  return stop && activity ? { stop, activity } : null
}
