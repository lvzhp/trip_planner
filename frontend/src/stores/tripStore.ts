import { create } from 'zustand'
import { api, resumeTurn, streamChat, type SendMessageBody } from '../api/client'
import { toast } from '../lib/toast'
import { classifyFailure } from '../lib/failureCopy'
import type {
  AskUserAnswer,
  CandidatePlace,
  ConfirmDayConflict,
  ConfirmDayResult,
  Constraints,
  ContextTag,
  Derived,
  DiffEntry,
  ModelSelection,
  PlanPatchPayload,
  RouteLeg,
  SseEvent,
  Stop,
  Trip,
  TripDetail,
} from '../types'

interface TripState {
  tripId: string | null
  trip: Trip | null
  derived: Derived | null
  events: SseEvent[]
  lastSeq: number
  readonly: boolean
  loading: boolean
  error: string | null
  sending: boolean
  sendError: string | null
  /** 同步失败状态（H17）：失败必须有出口，不能静默当作已保存 */
  syncFailed: boolean
  syncFailCount: number
  /** 用户主动停止生成：对话里给一条「已停止」系统提示（M12） */
  stopped: boolean
  /** 真流式 token 缓冲（H19）：只存当前回合，不写入 events */
  streaming: { turnId: string; text: string; gen: number } | null
  /** V2：流式代际计数。新 turn / 停止时 +1，旧的解析任务与迟到 delta 作废。 */
  streamGen: number
  diffTags: Record<string, string>
  changedDays: number[]
  /** F6：最近一个发生写入的 live 回合；只用于回合变更确认条 */
  changesTurnId: string | null
  diffNonce: number
  hydratedAt: number
  /** 距离行（§5）：相邻 stop 的路程。来源是服务端 route_legs + 行程派生。 */
  routeLegs: RouteLeg[]
  /** 正在重算的段（拖拽/加地点后显示「计算中」） */
  legsPending: { fromStopId: string; toStopId: string } | null
  /** 重算失败/未覆盖的段（显示「待更新」） */
  legsStale: string[]
  /** 行程卡「确定」的乐观更新 + 409 冲突回显（04 §3、§9） */
  confirmingDay: Record<number, boolean>
  confirmErrors: Record<number, ConfirmDayConflict | null>
  confirmDay: (dayIndex: number, advance: boolean) => Promise<ConfirmDayResult | null>
  hydrate: (tripId: string, readonly?: boolean) => Promise<void>
  sync: () => Promise<void>
  adoptDetail: (detail: TripDetail) => void
  refreshLegs: () => Promise<void>
  addPlace: (place: CandidatePlace, dayIndex: number, opts?: { silent?: boolean; atSeq?: number | null }) => Promise<string | null>
  removeStop: (stopId: string, opts?: { silent?: boolean }) => Promise<boolean>
  /** S1.5：从景点清单删除一个候选（已锁定会先重新打开清单） */
  removeSelectedSpot: (candidateId: string) => Promise<boolean>
  reorderDay: (dayIndex: number, stopIds: string[], opts?: { silent?: boolean }) => Promise<boolean>
  updateConstraints: (
    body: {
      destination?: string | null
      origin?: string | null
      startDate?: string | null
      endDate?: string | null
      travelers?: number | null
      budget?: number | null
      pace?: 'relaxed' | 'normal' | 'packed' | null
      syncDays?: 'shift' | 'trim' | null
    },
    opts?: { silent?: boolean },
  ) => Promise<boolean>
  applyEvent: (event: SseEvent, live?: boolean) => void
  send: (body: SendMessageBody) => Promise<void>
  resume: (turnId: string) => Promise<boolean>
  stop: () => void
  clearDiff: () => void
  reset: () => void
}

function legsFromPayload(payload: any): RouteLeg[] | null {
  const legs = payload?.routeLegs
  return Array.isArray(legs) ? (legs as RouteLeg[]) : null
}

let controller: AbortController | null = null

function diffToTags(diff: DiffEntry[], trip: Trip): { tags: Record<string, string>; days: number[] } {
  const tags: Record<string, string> = {}
  const days = new Set<number>()
  const findStopByActivity = (activityId?: string): { stopId: string; dayIndex: number } | null => {
    if (!activityId) return null
    for (const day of trip.days) {
      for (const stop of day.stops) {
        if (stop.activities.some(a => a.activityId === activityId)) {
          return { stopId: stop.stopId, dayIndex: day.dayIndex }
        }
      }
    }
    return null
  }
  for (const entry of diff) {
    if (entry.dayIndex != null) days.add(entry.dayIndex)
    if (entry.stopId) {
      tags[entry.stopId] = entry.label || (entry.op === 'add' ? '新增' : '已修改')
      continue
    }
    if (entry.field === 'rhythm' && entry.dayIndex != null) {
      const day = trip.days.find(d => d.dayIndex === entry.dayIndex)
      if (day?.stops[0]) tags[day.stops[0].stopId] = entry.label || `${entry.before} → ${entry.after}`
      continue
    }
    const found = findStopByActivity(entry.activityId)
    if (found) {
      tags[found.stopId] = entry.label || (entry.op === 'add' ? '新增' : '已修改')
      days.add(found.dayIndex)
    }
  }
  return { tags, days: [...days] }
}

export const useTripStore = create<TripState>((set, get) => ({
  tripId: null,
  trip: null,
  derived: null,
  events: [],
  lastSeq: 0,
  readonly: false,
  loading: false,
  error: null,
  sending: false,
  sendError: null,
  syncFailed: false,
  syncFailCount: 0,
  stopped: false,
  streaming: null,
  streamGen: 0,
  diffTags: {},
  changedDays: [],
  changesTurnId: null,
  diffNonce: 0,
  hydratedAt: 0,
  routeLegs: [],
  legsPending: null,
  legsStale: [],
  confirmingDay: {},
  confirmErrors: {},

  confirmDay: async (dayIndex, advance) => {
    const { tripId, trip, readonly } = get()
    if (!tripId || readonly || get().confirmingDay[dayIndex]) return null
    set(state => ({
      confirmingDay: { ...state.confirmingDay, [dayIndex]: true },
      confirmErrors: { ...state.confirmErrors, [dayIndex]: null },
    }))
    // 乐观更新：先把这一天画成 confirmed，等 SSE/详情对账
    const optimistic = trip
      ? {
          ...trip,
          days: trip.days.map(day =>
            day.dayIndex === dayIndex
              ? { ...day, status: 'confirmed' as const, confirmMemo: null }
              : day,
          ),
        }
      : trip
    if (optimistic) set({ trip: optimistic })
    try {
      const result = await api.confirmDay(tripId, dayIndex, advance)
      if (result.trip && result.derived) {
        set({ trip: result.trip, derived: result.derived })
      }
      // 服务端会自动推进下一天（system-origin turn）：轮询对账直到下一个 proposed 出现
      if (result.autoAdvance) {
        void (async () => {
          for (let attempt = 0; attempt < 40; attempt += 1) {
            await new Promise(resolve => setTimeout(resolve, 400))
            const before = get().trip?.days.find(d => d.status === 'proposed')?.dayIndex
            await get().sync()
            const after = get().trip?.days.find(d => d.status === 'proposed')?.dayIndex
            if (after && after !== before) break
            if (get().trip?.status === 'complete') break
          }
        })()
      }
      return result
    } catch (err) {
      const conflict = (err as any)?.confirmConflict as ConfirmDayConflict | undefined
      set(state => ({
        confirmErrors: { ...state.confirmErrors, [dayIndex]: conflict || null },
        // 回滚乐观更新
        trip: trip,
      }))
      toast(conflict?.message || (err instanceof Error ? err.message : '确认失败'), 'xCircle')
      return null
    } finally {
      set(state => ({ confirmingDay: { ...state.confirmingDay, [dayIndex]: false } }))
    }
  },

  hydrate: async (tripId, readonly = false) => {
    controller?.abort()
    controller = null
    set({
      tripId,
      confirmingDay: {},
      confirmErrors: {},
      loading: true,
      error: null,
      readonly,
      trip: null,
      derived: null,
      events: [],
      lastSeq: 0,
      diffTags: {},
      changedDays: [],
      changesTurnId: null,
      sendError: null,
      sending: false,
      syncFailed: false,
      syncFailCount: 0,
      stopped: false,
      streaming: null,
      routeLegs: [],
      legsPending: null,
      legsStale: [],
    })
    try {
      const detail: TripDetail = readonly ? await api.share(tripId) : await api.trip(tripId)
      set({
        trip: detail.trip,
        derived: detail.derived,
        events: detail.events,
        routeLegs: detail.routeLegs || [],
        lastSeq: detail.lastSeq,
        readonly: detail.readonly || readonly,
        loading: false,
        hydratedAt: Date.now(),
      })
    } catch (err) {
      set({ loading: false, error: err instanceof Error ? err.message : String(err) })
    }
  },

  sync: async () => {
    const { tripId, readonly, lastSeq } = get()
    if (!tripId) return
    try {
      const detail = readonly ? await api.share(tripId) : await api.trip(tripId)
      const fresh = await api.eventsAfter(tripId, lastSeq)
      const known = new Set(get().events.map(e => e.seq))
      const merged = [...get().events, ...fresh.events.filter(e => !known.has(e.seq))].sort(
        (a, b) => a.seq - b.seq,
      )
      set({
        trip: detail.trip,
        derived: detail.derived,
        events: merged,
        routeLegs: detail.routeLegs || get().routeLegs,
        lastSeq: Math.max(detail.lastSeq, fresh.lastSeq, lastSeq),
        syncFailed: false,
        syncFailCount: 0,
      })
    } catch {
      // 同步失败不能静默：顶栏状态条给出「未同步 · 重试」，本地数据保留。
      set(state => ({ syncFailed: true, syncFailCount: state.syncFailCount + 1 }))
    }
  },

  adoptDetail: detail => {
    set({
      trip: detail.trip,
      derived: detail.derived,
      events: detail.events,
      routeLegs: detail.routeLegs || get().routeLegs,
      lastSeq: detail.lastSeq,
      readonly: detail.readonly || get().readonly,
    })
  },

  refreshLegs: async () => {
    const { tripId } = get()
    if (!tripId) return
    try {
      const data = await api.refreshRoutes(tripId)
      set({ routeLegs: data.legs || [], legsPending: null })
      if (data.message) toast(data.message, 'info')
    } catch (err) {
      // 失败保留旧值，但明确标「待更新」，不做静默成功
      set(state => ({
        legsPending: null,
        legsStale: [...new Set([...state.legsStale, state.legsPending ? `${state.legsPending.fromStopId}__${state.legsPending.toStopId}` : ''])].filter(Boolean),
      }))
      toast(err instanceof Error ? err.message : '距离重算失败，旧值已保留并标记待更新', 'xCircle')
    }
  },

  removeSelectedSpot: async candidateId => {
    const { tripId, readonly } = get()
    if (!tripId || readonly) return false
    try {
      const detail = await api.removeSpotCandidate(tripId, candidateId)
      get().adoptDetail(detail)
      toast('已从景点清单删除；确认新版清单后才会重新锁定', 'checkCircle')
      return true
    } catch (err) {
      toast(err instanceof Error ? err.message : '删除景点失败', 'xCircle')
      return false
    }
  },

  addPlace: async (place, dayIndex, opts = {}) => {
    const { tripId, trip, readonly } = get()
    if (!tripId || readonly) return null
    const beforeIds = new Set((trip?.days || []).flatMap(d => d.stops.map(s => s.stopId)))
    try {
      const detail = await api.addStop(tripId, {
        dayIndex,
        atSeq: opts.atSeq ?? null,
        name: place.name,
        category: place.category,
        city: place.city,
        address: place.address,
        lat: place.lat,
        lng: place.lng,
        amapPoiId: place.poiId && !place.poiId.startsWith('q:') ? place.poiId : null,
        sourceRef: place.added ? null : `poi:user:${place.poiId}`,
      })
      get().adoptDetail(detail)
      void get().refreshLegs()
      const newStop = (detail.trip.days[dayIndex - 1]?.stops || []).find(s => !beforeIds.has(s.stopId))
      if (!opts.silent) {
        toast(`已加入 Day ${dayIndex}`, 'checkCircle', {
          action: newStop
            ? { label: '撤销', onClick: () => void get().removeStop(newStop.stopId, { silent: true }) }
            : undefined,
        })
      }
      return newStop?.stopId ?? null
    } catch (err) {
      toast(err instanceof Error ? err.message : '加入失败，已回滚', 'xCircle')
      return null
    }
  },

  removeStop: async (stopId, opts = {}) => {
    const { tripId, readonly, trip } = get()
    if (!tripId || readonly) return false
    // 撤销需要被删 stop 的原始信息与所在天（删除后就取不回了）
    let removed: Stop | null = null
    let removedDayIndex = 1
    let removedAtSeq: number | null = null
    if (trip) {
      for (const day of trip.days) {
        const index = day.stops.findIndex(stop => stop.stopId === stopId)
        if (index >= 0) {
          removed = day.stops[index]
          removedDayIndex = day.dayIndex
          // 撤销必须回到原位：at_seq 是 1-based 插入位置（M11）
          removedAtSeq = index + 1
          break
        }
      }
    }
    const removedInfo = removed
    try {
      const detail = await api.deleteStop(tripId, stopId)
      get().adoptDetail(detail)
      void get().refreshLegs()
      if (!opts.silent) {
        toast('已移出行程', 'info', {
          action: removedInfo
            ? {
                label: '撤销',
                onClick: () =>
                  void get().addPlace(
                    {
                      poiId: removedInfo.poi.amapPoiId || removedInfo.stopId,
                      name: removedInfo.poi.name,
                      category: 'place',
                      lat: removedInfo.poi.lat ?? null,
                      lng: removedInfo.poi.lng ?? null,
                      city: removedInfo.poi.city ?? null,
                      address: removedInfo.poi.address ?? null,
                      source: 'saved',
                    },
                    removedDayIndex,
                    { silent: true, atSeq: removedAtSeq },
                  ),
              }
            : undefined,
        })
      }
      return true
    } catch (err) {
      toast(err instanceof Error ? err.message : '移出失败', 'xCircle')
      return false
    }
  },

  reorderDay: async (dayIndex, stopIds, opts = {}) => {
    const { tripId, trip, readonly } = get()
    if (!tripId || readonly) return false
    const previous = (trip?.days.find(d => d.dayIndex === dayIndex)?.stops || []).map(s => s.stopId)
    set({ legsPending: { fromStopId: stopIds[0] || '', toStopId: stopIds[stopIds.length - 1] || '' } })
    try {
      const detail = await api.reorderStops(tripId, dayIndex, stopIds)
      get().adoptDetail(detail)
      await get().refreshLegs()
      if (!opts.silent) {
        toast(`Day ${dayIndex} 顺序已更新`, 'checkCircle', {
          action: previous.length ? { label: '撤销', onClick: () => void get().reorderDay(dayIndex, previous, { silent: true }) } : undefined,
        })
      }
      return true
    } catch (err) {
      set({ legsPending: null })
      toast(err instanceof Error ? err.message : '重排失败', 'xCircle')
      return false
    }
  },

  updateConstraints: async (body, opts = {}) => {
    const { tripId, trip, readonly } = get()
    if (!tripId || readonly) return false
    const before: Constraints | undefined = trip?.constraints
    try {
      const detail = await api.patchConstraints(tripId, body)
      get().adoptDetail(detail)
      if (!opts.silent) {
        const undo: Record<string, any> = {}
        if (body.travelers != null) undo.travelers = before?.travelers ?? null
        if (body.budget != null) undo.budget = before?.budget?.total ?? null
        if (body.destination != null) undo.destination = before?.destination ?? null
        if (body.startDate != null || body.endDate != null) {
          undo.startDate = before?.dateRange?.start ?? null
          undo.endDate = before?.dateRange?.end ?? null
          undo.syncDays = 'shift'
        }
        const hasUndo = Object.keys(undo).length > 0
        toast('行程参数已更新', 'checkCircle', {
          action: hasUndo ? { label: '撤销', onClick: () => void get().updateConstraints(undo, { silent: true }) } : undefined,
        })
      }
      return true
    } catch (err) {
      toast(err instanceof Error ? err.message : '参数更新失败', 'xCircle')
      return false
    }
  },

  applyEvent: (event, live = true) => {
    if (event.seq > 0 && get().events.some(e => e.seq === event.seq)) return
    // 流式 token 不进 events（否则每条 token 都触发整列表重建）；只更新缓冲。
    // V2：token 事件（新协议）与旧 message.partial 都收；gen 不匹配的迟到 delta 丢弃。
    if (
      (event.type === 'token' || event.type === 'message') &&
      event.payload?.partial
    ) {
      const turnId = event.turnId || 'turn'
      set(state => ({
        streaming: {
          turnId,
          gen: state.streamGen,
          text:
            state.streaming &&
            state.streaming.turnId === turnId &&
            state.streaming.gen === state.streamGen
              ? state.streaming.text + (event.payload?.text || '')
              : event.payload?.text || '',
        },
      }))
      return
    }
    const nextEvents = [...get().events, event]
    const patch: Partial<TripState> = {
      events: nextEvents,
      lastSeq: Math.max(get().lastSeq, event.seq || 0),
    }
    // 完整 assistant 消息到达：流式气泡收口，由真实消息接管
    if (event.type === 'message' && event.payload?.role === 'assistant') patch.streaming = null
    if (live && event.type === 'plan_patch') {
      const payload = event.payload as unknown as PlanPatchPayload
      if (payload?.trip && payload?.derived) {
        const { tags, days } = diffToTags(payload.diff || [], payload.trip)
        patch.trip = payload.trip
        patch.derived = payload.derived
        patch.diffTags = { ...get().diffTags, ...tags }
        patch.changedDays = days
        patch.changesTurnId = event.turnId || null
        patch.diffNonce = get().diffNonce + 1
        const legs = legsFromPayload(payload)
        if (legs) {
          // plan_patch 不带 polyline（避免事件流膨胀）：保留同一 leg 的已有几何
          const previous = get().routeLegs
          patch.routeLegs = legs.map(leg => {
            const old = previous.find(item => item.legId === leg.legId)
            return old?.polyline ? { ...leg, polyline: old.polyline } : leg
          })
        }
      }
    }
    if (live && event.type === 'day_confirmed') {
      const payload = event.payload || {}
      const dayIndex = Number(payload.dayIndex ?? payload.day_index)
      const trip = get().trip
      if (trip && Number.isFinite(dayIndex)) {
        patch.trip = {
          ...trip,
          status: (payload.tripStatus || payload.trip_status || trip.status) as Trip['status'],
          days: trip.days.map(day =>
            day.dayIndex === dayIndex ? { ...day, status: 'confirmed' as const } : day,
          ),
        }
      }
    }
    if (live && event.type === 'route') {
      const payload = event.payload || {}
      if (payload.legId) {
        const legs = [...get().routeLegs]
        const index = legs.findIndex(leg => leg.legId === payload.legId)
        const next: RouteLeg = {
          legId: payload.legId,
          fromStopId: payload.fromStopId,
          toStopId: payload.toStopId,
          mode: payload.mode || 'drive',
          distanceM: payload.distanceM ?? null,
          durationMin: payload.durationMin ?? null,
          source: payload.source ?? null,
        }
        if (index >= 0) legs[index] = { ...legs[index], ...next }
        else legs.push(next)
        patch.routeLegs = legs
      }
    }
    set(patch)
  },

  send: async body => {
    const { tripId, sending } = get()
    if (!tripId || sending) return
    controller = new AbortController()
    const signal = controller.signal
    // V2：新 turn 开启新一代流式；旧代的迟到事件在 onEvent 里直接丢弃
    const gen = get().streamGen + 1
    set({ sending: true, sendError: null, stopped: false, streaming: null, streamGen: gen })
    let sawEvent = false
    let retried = false
    try {
      for (;;) {
        try {
          await streamChat(tripId, body, {
            signal,
            onEvent: event => {
              if (get().streamGen !== gen) return
              sawEvent = true
              get().applyEvent(event, true)
            },
          })
          break
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') {
            set({ sending: false, streaming: null })
            return
          }
          const kind = classifyFailure(err)
          // F4-v3：只在「一个事件都没收到」时自动重试一次。已经跑过工具/写过
          // 行程的回合不能重放，否则会重复执行。
          if (!retried && !sawEvent && (kind === 'network' || kind === 'server')) {
            retried = true
            await new Promise(resolve => setTimeout(resolve, 700))
            if (signal.aborted) {
              set({ sending: false, streaming: null })
              return
            }
            continue
          }
          set({ sendError: err instanceof Error ? err.message : String(err) })
          // Network blip: pull missed events, then the user can retry.
          await get().sync()
          break
        }
      }
    } finally {
      controller = null
      // 正常结束后以服务端完整消息为准；残留的流式缓冲一律清掉
      set({ sending: false, streaming: null })
    }
  },

  resume: async (turnId: string) => {
    const { tripId, sending } = get()
    if (!tripId || sending) return false
    controller = new AbortController()
    const signal = controller.signal
    const gen = get().streamGen + 1
    set({ sending: true, sendError: null, stopped: false, streaming: null, streamGen: gen })
    try {
      await resumeTurn(tripId, turnId, {
        signal,
        onEvent: event => {
          if (get().streamGen !== gen) return
          get().applyEvent(event, true)
        },
      })
      return true
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        set({ sending: false, streaming: null })
        return false
      }
      set({ sendError: err instanceof Error ? err.message : String(err) })
      await get().sync()
      return false
    } finally {
      controller = null
      set({ sending: false, streaming: null })
    }
  },

  stop: () => {
    const { streaming, tripId, events, streamGen } = get()
    controller?.abort()
    controller = null
    const turnId =
      streaming?.turnId ||
      [...events].reverse().find(event => event.turnId)?.turnId ||
      null
    const segments = streaming?.text
      ? streaming.text.split(/\n\s*\n/).filter(part => part.trim()).length
      : 0
    // 停止不是失败：给用户一条可见的「已停止」，并允许继续补充指令（M12）
    // V2：代际 +1，旧流式的迟到 delta 作废
    set({ sending: false, stopped: true, streaming: null, streamGen: streamGen + 1 })
    // F3：把「已停止 · 保留已生成的 N 段」写进事件流，刷新/回放不丢
    if (tripId && turnId) {
      void api
        .stopTurn(tripId, turnId, segments)
        .then(response => {
          if (response?.event) get().applyEvent(response.event, true)
        })
        .catch(() => {
          /* 停止记录失败不阻塞用户；已生成内容仍保留在本地 */
        })
    }
  },

  clearDiff: () => set({ diffTags: {}, changedDays: [], changesTurnId: null }),

  reset: () =>
    set({
      tripId: null,
      trip: null,
      derived: null,
      events: [],
      lastSeq: 0,
      loading: false,
      error: null,
      sending: false,
      sendError: null,
      syncFailed: false,
      syncFailCount: 0,
      stopped: false,
      streaming: null,
      diffTags: {},
      changedDays: [],
      changesTurnId: null,
      readonly: false,
      routeLegs: [],
      legsPending: null,
      legsStale: [],
      confirmingDay: {},
      confirmErrors: {},
    }),
}))

/** Convenience selectors used across components. */
export function useTrip() {
  return useTripStore(s => s.trip)
}
export function useDerived() {
  return useTripStore(s => s.derived)
}

export type { AskUserAnswer, ContextTag, ModelSelection }
