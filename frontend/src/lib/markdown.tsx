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
