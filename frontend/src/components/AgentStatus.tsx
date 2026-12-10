/**
 * Agent 状态行（V3 / V1 的地基）。
 *
 * 长任务里用户判断「是不是卡死」只看文字有没有变化：
 * - 文案绑定当前工具（后端 _describe_call 的 summary），工具切换才换句；
 * - 右侧计时用等宽数字，避免每秒重排时抖动；
 * - 三阶段点只表达「在想 / 在做 / 在写」，不假装可测的百分比。
 */
export type AgentPhase = 'thinking' | 'tooling' | 'writing'

const PHASES: { key: AgentPhase; label: string }[] = [
  { key: 'thinking', label: '理解需求' },
  { key: 'tooling', label: '查询与核算' },
  { key: 'writing', label: '组织回答' },
]

export function AgentStatus({
  phase,
  label,
  elapsed,
  hintAfter = 20,
}: {
  phase: AgentPhase
  label: string
  elapsed: number
  /** 多少秒后提示「可以先做别的」（服务端可配） */
  hintAfter?: number
}) {
  const activeIndex = Math.max(0, PHASES.findIndex(item => item.key === phase))
  return (
    <div
      className={`agent-status phase-${phase}`}
      role="status"
      aria-label={`当前阶段：${PHASES[activeIndex].label}。${label}`}
    >
      <span className="agent-phases" aria-hidden="true">
        {PHASES.map((item, index) => (
          <i
            key={item.key}
            className={index < activeIndex ? 'done' : index === activeIndex ? 'active' : ''}
            title={item.label}
          />
        ))}
      </span>
      <span className="agent-status-main">
        <span className="agent-status-label" title={label}>{label}</span>
        {/* 计时每秒都在变，不进读屏，只让工具文案变化触发播报 */}
        {elapsed > 0 && (
          <span className="agent-status-timer num" aria-hidden="true">已用 {elapsed}s</span>
        )}
      </span>
      {elapsed >= hintAfter && (
        <span className="agent-status-hint">任务较长，可先做别的；完成后会留在这里。</span>
      )}
    </div>
  )
}
