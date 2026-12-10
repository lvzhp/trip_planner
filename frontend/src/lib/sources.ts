/**
 * 来源白名单（F8）：把 AI 引用的 URL 映射到能直开的原生 App，
 * 打不开时回落到 Web，不弹错误。
 */
import { openExternalUrl, openPlaceLink } from '../platform/shell'
import { toast } from './toast'

export type SourceKind = 'amap' | 'ctrip' | 'mafengwo' | 'xiaohongshu' | 'wechat' | 'web'

export interface SourceMeta {
  kind: SourceKind
  label: string
  icon: string
  host: string
}

const RULES: { match: RegExp; kind: SourceKind; label: string; icon: string }[] = [
  { match: /(^|\.)amap\.com$/i, kind: 'amap', label: '高德地图', icon: 'map' },
  { match: /(^|\.)(ctrip\.com|trip\.com|trip\.cn)$/i, kind: 'ctrip', label: '携程', icon: 'ticket' },
  { match: /(^|\.)mafengwo\.cn$/i, kind: 'mafengwo', label: '马蜂窝', icon: 'compass' },
  { match: /(^|\.)(xiaohongshu\.com|xhslink\.com)$/i, kind: 'xiaohongshu', label: '小红书', icon: 'compass' },
  { match: /^mp\.weixin\.qq\.com$/i, kind: 'wechat', label: '微信公众号', icon: 'wechat' },
]

export function parseSource(rawUrl: string): SourceMeta {
  let host = ''
  try {
    host = new URL(rawUrl).hostname.replace(/^www\./, '')
  } catch {
    return { kind: 'web', label: '网页', icon: 'web', host: '' }
  }
  const rule = RULES.find(item => item.match.test(host))
  if (rule) return { kind: rule.kind, label: rule.label, icon: rule.icon, host }
  return { kind: 'web', label: host || '网页', icon: 'web', host }
}

/** 从高德网页 URL 里取 poiid / 坐标，转成可唤起 App 的 URI。 */
function openAmapUrl(url: URL, name?: string): boolean {
  const poiid = url.searchParams.get('poiid') || url.searchParams.get('poiId')
  if (!poiid) return false
  void openPlaceLink({
    name: name || '地点',
    amapPoiId: poiid,
    mode: 'car',
    webUrl: url.toString(),
  }).then(result => {
    if (result === 'failed') openExternalUrl(url.toString())
  })
  return true
}

export function openSource(rawUrl: string, name?: string): void {
  if (!rawUrl) return
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    toast('链接格式不正确', 'xCircle')
    return
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    toast('只支持打开网页来源', 'xCircle')
    return
  }
  const meta = parseSource(rawUrl)
  if (meta.kind === 'amap' && openAmapUrl(url, name)) return
  openExternalUrl(rawUrl)
}
