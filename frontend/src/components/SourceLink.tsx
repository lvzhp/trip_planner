import { Icon } from '../lib/icons'
import { openSource, parseSource } from '../lib/sources'

/**
 * 来源链接（F8）：白名单内的来源显示平台图标与名称，
 * 点击走宿主能力（App 内浏览器 / 高德原生页 / 小程序原生页）。
 */
export function SourceLink({
  url,
  label,
  name,
  className = '',
}: {
  url: string
  /** 显示文案前缀，如「出处」「出处2」；缺省用来源名 */
  label?: string
  /** 打开高德时用于导航/搜索的地点名 */
  name?: string
  className?: string
}) {
  const source = parseSource(url)
  // F8：白名单平台（高德/携程/马蜂窝）走 App 深链或系统链接唤起，其余回落网页
  const appSource =
    source.kind === 'amap' || source.kind === 'ctrip' || source.kind === 'mafengwo'
  return (
    <button
      type="button"
      className={`source-link ${className}`.trim()}
      title={url}
      onClick={event => {
        event.stopPropagation()
        openSource(url, name)
      }}
    >
      <Icon name={source.icon} className="source-link-icon" />
      <span className="source-link-label">{label || source.label}</span>
      <span className="source-link-app">{appSource ? '在 App 中打开' : '打开网页'}</span>
      <Icon name="arrowUpRight" className="source-link-out" />
    </button>
  )
}
