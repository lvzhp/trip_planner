/** F7：按中文标点切句，长按时复制指针下的那一句。 */
export interface Sentence {
  text: string
  start: number
  end: number
}

const SENTENCE_END = /[。！？；!?;]|\n+/g

export function splitSentences(text: string): Sentence[] {
  const out: Sentence[] = []
  let start = 0
  SENTENCE_END.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SENTENCE_END.exec(text))) {
    const end = match.index + match[0].length
    const piece = text.slice(start, end).trim()
    if (piece) out.push({ text: piece, start, end })
    start = end
  }
  const rest = text.slice(start).trim()
  if (rest) out.push({ text: rest, start, end: text.length })
  return out
}

/** 复制/引用时去掉 markdown 标记，用户要的是读得懂的句子。 */
export function plainText(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`{1,3}([^`]+)`{1,3}/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^[-*+]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function sentenceAtOffset(text: string, offset: number): string {
  const list = splitSentences(text)
  if (list.length === 0) return text.trim()
  const hit = list.find(item => offset >= item.start && offset <= item.end)
  return (hit || list[0]).text
}

/** 光标在某个元素内的全局文本偏移；取不到时返回 -1。 */
export function offsetWithin(root: HTMLElement, node: Node | null, offset: number): number {
  if (!node) return -1
  let total = 0
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let current = walker.nextNode()
  while (current) {
    if (current === node) return total + offset
    total += (current.textContent || '').length
    current = walker.nextNode()
  }
  return -1
}

export function sentenceAtPoint(root: HTMLElement, x: number, y: number, fallback: string): string {
  const doc = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
  }
  let node: Node | null = null
  let offset = 0
  if (doc.caretRangeFromPoint) {
    const range = doc.caretRangeFromPoint(x, y)
    if (range) {
      node = range.startContainer
      offset = range.startOffset
    }
  } else if (doc.caretPositionFromPoint) {
    const pos = doc.caretPositionFromPoint(x, y)
    if (pos) {
      node = pos.offsetNode
      offset = pos.offset
    }
  }
  const global = offsetWithin(root, node, offset)
  if (global < 0) return splitSentences(fallback)[0]?.text || fallback.trim()
  // 渲染后的文本可能因 chip 标签与原文有偏差，偏移落在范围内才采用
  if (global > fallback.length) return splitSentences(fallback)[0]?.text || fallback.trim()
  return sentenceAtOffset(fallback, global)
}
