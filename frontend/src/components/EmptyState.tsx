import type { ReactNode } from 'react'

/**
 * 空态四段式（U4）：插画 / 标题 / 副标题（限宽）/ 动作。
 * `extra` 放按钮类内容（推荐词），不要求在输入框里打字。
 */
export function EmptyState({
  illustration,
  title,
  sub,
  action,
  extra,
  className = '',
}: {
  illustration?: ReactNode
  title: string
  sub?: string
  action?: ReactNode
  extra?: ReactNode
  className?: string
}) {
  return (
    <div className={`empty-state ${className}`.trim()}>
      {illustration && <div className="es-illustration">{illustration}</div>}
      <h2 className="es-title">{title}</h2>
      {sub && <p className="es-sub">{sub}</p>}
      {action && <div className="es-action">{action}</div>}
      {extra && <div className="es-extra">{extra}</div>}
    </div>
  )
}
