import { memo, useMemo } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

/**
 * V2：流式最后一块的尾部处理（docs/optimization/02-motion.md V2.4）。
 * 把最后一块里未闭合的 ``` / ~~~ 围栏、**、单反引号、没写完的表格行尾
 * 切出来单独渲染为 `opacity: 0`——不显示半截 Markdown 标记，也不提前把
 * 未完成的内容当成已闭合格式。协议块 <ask_user> 在完整消息到达前整段隐藏。
 */
export function splitMarkdownTail(text: string): { visible: string; hidden: string } {
  let src = text
  const askIndex = src.search(/<ask_user[\s>]/i)
  if (askIndex >= 0) src = src.slice(0, askIndex)
  for (const fence of ['```', '~~~']) {
    const count = src.split(fence).length - 1
    if (count % 2 === 1) {
      const open = src.lastIndexOf(fence)
      return { visible: src.slice(0, open), hidden: src.slice(open) }
    }
  }
  const boldCount = (src.match(/\*\*/g) || []).length
  if (boldCount % 2 === 1) {
    const open = src.lastIndexOf('**')
    return { visible: src.slice(0, open), hidden: src.slice(open) }
  }
  const backticks: number[] = []
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== '`' || src[i - 1] === '\\') continue
    if (src[i - 1] === '`' || src[i + 1] === '`') continue
    backticks.push(i)
  }
  if (backticks.length % 2 === 1) {
    const open = backticks[backticks.length - 1]
    return { visible: src.slice(0, open), hidden: src.slice(open) }
  }
  const lines = src.split('\n')
  const lastLine = lines[lines.length - 1]
  if (lastLine.trimStart().startsWith('|') && !lastLine.trimEnd().endsWith('|')) {
    const lastPipe = lastLine.lastIndexOf('|')
    if (lastPipe >= 0) {
      return {
        visible: [...lines.slice(0, -1), lastLine.slice(0, lastPipe + 1)].join('\n'),
        hidden: lastLine.slice(lastPipe + 1),
      }
    }
  }
  return { visible: src, hidden: '' }
}

/**
 * 把流式文本切成块（段落 / 列表 / 表格 / 代码块）。
 * 代码围栏内部的空行不切；块之间靠空行分隔。
 */
export function splitMarkdownBlocks(input: string): { text: string; complete: boolean }[] {
  const blocks: string[] = []
  let buf = ''
  let fence: string | null = null
  const lines = input.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const fenceMatch = line.match(/^\s*(```|~~~)/)
    if (fenceMatch) {
      if (fence === fenceMatch[1]) fence = null
      else if (!fence) fence = fenceMatch[1]
    }
    buf += (index ? '\n' : '') + line
    if (!fence && line.trim() === '' && index < lines.length - 1) {
      const rest = lines.slice(index + 1)
      if (rest.some(restLine => restLine.trim())) {
        const candidate = buf.replace(/\s+$/, '')
        if (candidate.trim()) blocks.push(candidate)
        buf = ''
      }
    }
  }
  if (buf.trim()) blocks.push(buf)
  // 末尾有空行 = 最后一块已经写完；否则最后一块仍在增长
  const lastComplete = /\n\s*\n$/.test(input)
  const out: { text: string; complete: boolean }[] = []
  blocks.forEach((block, index) => {
    const isLast = index === blocks.length - 1
    out.push({ text: block, complete: isLast ? lastComplete : true })
  })
  return out
}

/**
 * markdown 解析是高频路径：长会话里每条新事件都会重渲染整个列表，
 * 这里用 memo 阻断同文本的重复解析（M18）。
 */
export const Markdown = memo(function Markdown({
  children,
}: {
  children: string
  streaming?: boolean
}) {
  return (
    <div className="md-body">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
        {children}
      </ReactMarkdown>
    </div>
  )
})

/**
 * 已完成块只解析一次；流式时只有最后一块随 token 变化（V2）。
 * 每块淡入用 --dur-fast，不做逐字打字机。
 * 最后一块的未闭合尾部不进 Markdown 解析，另以 opacity:0 占位（V2.4）。
 */
const MarkdownBlock = memo(function MarkdownBlock({
  text,
  partial,
  generation,
}: {
  text: string
  partial: boolean
  generation: number
}) {
  const { visible, hidden } = useMemo(
    () => (partial ? splitMarkdownTail(text) : { visible: text, hidden: '' }),
    [text, partial],
  )
  return (
    <div className="md-block" data-gen={generation}>
      {visible.trim() && (
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
          {visible}
        </ReactMarkdown>
      )}
      {hidden && (
        <span className="md-tail-hidden" aria-hidden="true">
          {hidden}
        </span>
      )}
    </div>
  )
})

export function StreamingMarkdown({
  text,
  generation = 0,
}: {
  text: string
  generation?: number
}) {
  const blocks = useMemo(() => splitMarkdownBlocks(text), [text])
  return (
    <div className="md-body md-streaming">
      {blocks.map((block, index) => (
        <MarkdownBlock
          key={`${generation}-${index}`}
          text={block.text}
          partial={!block.complete}
          generation={generation}
        />
      ))}
    </div>
  )
}

export const markdownComponents = {
  a: ({ children: c, href }: any) => (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {c}
    </a>
  ),
  // 表格必须有自己的容器：手机宽度放不下三列时横向滚动，而不是把列挤成一条
  table: ({ children: c }: any) => (
    <div className="md-table-wrap">
      <table>{c}</table>
    </div>
  ),
}
