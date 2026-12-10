import { memo, useMemo } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

/**
 * 流式 token 的尾部稳定化（H19）：
 * - 协议块（<ask_user>）在完整消息到达前不渲染，避免用户看到半截 JSON；
 * - 未闭合的 ``` / ** / ` 先补上闭合符，避免整段渲染成裸标记。
 * 最终完整消息会替换这段预览，所以这里只求「不闪、不脏」。
 */
export function stabilizePartialMarkdown(text: string): string {
  let out = text
  const askIndex = out.search(/<ask_user[\s>]/i)
  if (askIndex >= 0) out = out.slice(0, askIndex)
  for (const fence of ['```', '~~~']) {
    const count = out.split(fence).length - 1
    if (count % 2 === 1) out += `\n${fence}`
  }
  const boldCount = (out.match(/\*\*/g) || []).length
  if (boldCount % 2 === 1) out += '**'
  const codeCount = (out.match(/(?<!\\)`/g) || []).length
  if (codeCount % 2 === 1) out += '`'
  return out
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
  streaming = false,
}: {
  children: string
  streaming?: boolean
}) {
  const text = useMemo(
    () => (streaming ? stabilizePartialMarkdown(children) : children),
    [children, streaming],
  )
  return (
    <div className={`md-body${streaming ? ' md-streaming' : ''}`}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
        {text}
      </ReactMarkdown>
    </div>
  )
})

/**
 * 已完成块只解析一次；流式时只有最后一块随 token 变化（V2）。
 * 每块淡入用 --dur-fast，不做逐字打字机。
 */
const MarkdownBlock = memo(function MarkdownBlock({
  text,
  partial,
}: {
  text: string
  partial: boolean
}) {
  const body = useMemo(
    () => (partial ? stabilizePartialMarkdown(text) : text),
    [text, partial],
  )
  return (
    <div className="md-block">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
        {body}
      </ReactMarkdown>
    </div>
  )
})

export function StreamingMarkdown({ text }: { text: string }) {
  const blocks = useMemo(() => splitMarkdownBlocks(text), [text])
  return (
    <div className="md-body md-streaming">
      {blocks.map((block, index) => (
        <MarkdownBlock key={index} text={block.text} partial={!block.complete} />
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
