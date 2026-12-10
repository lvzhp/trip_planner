import { runtime } from '../platform/runtime'

/** F11：可回放的会话定位参数（turn + seq）。 */
export interface ReplayTarget {
  turnId: string | null
  seq: number | null
}

export function readReplayTarget(search: string): ReplayTarget | null {
  const params = new URLSearchParams(search)
  const turnId = params.get('turn')
  const rawSeq = Number(params.get('seq'))
  const seq = Number.isFinite(rawSeq) && rawSeq > 0 ? rawSeq : null
  if (!turnId && seq == null) return null
  return { turnId, seq }
}

/** 生成可复制给开发者 / 回归库的回放链接。 */
export function buildReplayUrl(tripId: string, turnId: string, seq: number): string {
  const path = `/t/${encodeURIComponent(tripId)}?turn=${encodeURIComponent(turnId)}&seq=${seq}`
  const origin = window.location.origin
  if (runtime.routerMode === 'hash') {
    const base = window.location.pathname.replace(/[^/]*$/, '')
    return `${origin}${base}#${path}`
  }
  return `${origin}${path}`
}
