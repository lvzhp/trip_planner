import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

/**
 * ARIA 复合组件键盘辅助（T6 无障碍批量）。
 *
 * 只做键盘事件 → 焦点移动，不持有状态；调用方通过 onSelectIndex / onClose
 * 把「选中的是哪一项」映射回自己的 state。约定：
 * - 容器自身带 role="menu" / role="tablist"，可导航项带 role="menuitem" / role="tab"；
 * - 过滤 disabled / aria-disabled 项；
 * - 首尾循环（Home/End 直达）。
 */

type CloseReason = 'escape'

function isEnabled(el: HTMLElement): boolean {
  return !el.hasAttribute('disabled') && el.getAttribute('aria-disabled') !== 'true'
}

function navigableItems(container: HTMLElement, selector: string): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(isEnabled)
}

/** 打开菜单/片段后把焦点送进第一项（键盘用户才能接着用方向键）。 */
export function focusFirst(container: HTMLElement | null, selector = '[role="menuitem"]'): void {
  if (!container) return
  const [first] = navigableItems(container, selector)
  first?.focus()
}

/** role="menu"：↑/↓ 循环、Home/End、Esc 关闭并回焦触发器。 */
export function onMenuKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
  onClose: (reason: CloseReason) => void,
  selector = '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]',
): void {
  const items = navigableItems(event.currentTarget, selector)
  if (!items.length) return
  const active = document.activeElement as HTMLElement | null
  const index = active ? items.indexOf(active) : -1
  let next = -1
  if (event.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % items.length
  else if (event.key === 'ArrowUp') next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = items.length - 1
  else if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    onClose('escape')
    return
  }
  if (next < 0) return
  event.preventDefault()
  items[next].focus()
}

/** role="tablist"：方向键循环 + Home/End，选中即激活（automatic activation）。 */
export function onTabListKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
  onSelectIndex: (index: number) => void,
  orientation: 'horizontal' | 'vertical' = 'horizontal',
): void {
  const tabs = navigableItems(event.currentTarget, '[role="tab"]')
  if (!tabs.length) return
  const active = document.activeElement as HTMLElement | null
  const index = active ? tabs.indexOf(active) : -1
  const forward = orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight'
  const backward = orientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft'
  let next = -1
  if (event.key === forward) next = index < 0 ? 0 : (index + 1) % tabs.length
  else if (event.key === backward) next = index < 0 ? tabs.length - 1 : (index - 1 + tabs.length) % tabs.length
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = tabs.length - 1
  if (next < 0) return
  event.preventDefault()
  tabs[next].focus()
  onSelectIndex(next)
}
