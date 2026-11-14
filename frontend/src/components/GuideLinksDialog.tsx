import { useEffect, useMemo, useRef, useState } from 'react'
import { useUiStore } from '../stores/uiStore'
import { useTripStore } from '../stores/tripStore'
import { useAppStore } from '../stores/appStore'
import { Icon } from '../lib/icons'
import { toast } from '../lib/toast'

/** 与后端 `URL_RE` 保持一致：中文标点不能吞进链接。 */
const URL_RE = /https?:\/\/[^\s<>"'）)\]】》，。；：！？、]+/g
const XHS_HOST_RE = /(^|\.)xiaohongshu\.com$/i
const XHS_SHORT_HOST_RE = /(^|\.)xhslink\.(com|cn)$/i
const XHS_TOKEN_RE = /[?&]xsec_token=/i
const FALLBACK_MAX_LINKS = 30

interface ParsedLink {
  raw: string
  host: string
  kind: 'xhs' | 'short' | 'web'
  missingToken: boolean
}

function parseLinks(text: string): ParsedLink[] {
  const matches = text.match(URL_RE) || []
  const seen = new Set<string>()
  const out: ParsedLink[] = []
  for (const raw of matches) {
    const url = raw.replace(/[.,;:!?]+$/, '')
    if (seen.has(url)) continue
    seen.add(url)
    let host = ''
    try {
      host = new URL(url).hostname
    } catch {
      continue
    }
    const short = XHS_SHORT_HOST_RE.test(host)
    const xhs = XHS_HOST_RE.test(host)
    out.push({
      raw: url,
      host,
      kind: short ? 'short' : xhs ? 'xhs' : 'web',
      missingToken: xhs && !short && !XHS_TOKEN_RE.test(url),
    })
  }
  return out
}

/**
 * 「参考攻略」链接卡（progressive-plan 03 §7 / 06）。
 *
 * 只负责收集用户主动发来的链接；读取由服务端 `fetch_guide` 完成。
 * 小红书链接必须是「分享 → 复制链接」得到的完整链接（带 xsec_token），
 * 裸链会明确提示，而不是让用户等到失败状态条。
 */
export function GuideLinksDialog({ onSend }: { onSend: (text: string) => void }) {
  const open = useUiStore(s => s.guideLinksOpen)
  const close = useUiStore(s => s.closeGuideLinks)
  const setPasteMode = useUiStore(s => s.setPasteMode)
  const focusComposer = useUiStore(s => s.focusComposer)
  const readonly = useTripStore(s => s.readonly)
  const sending = useTripStore(s => s.sending)
  const configuredMax = useAppStore(s => s.config?.guideMaxUrls)
  const maxLinks = Math.max(1, configuredMax ?? FALLBACK_MAX_LINKS)
  const [text, setText] = useState('')
  const [requirements, setRequirements] = useState('')
  const [hint, setHint] = useState<string | null>(null)
  const taRef = useRef<HTMLTextAreaElement>(null)

  const links = useMemo(() => parseLinks(text), [text])
  const overflow = links.length > maxLinks
  const badCount = links.filter(link => link.missingToken).length

  useEffect(() => {
    if (!open) return
    setHint(null)
    const timer = window.setTimeout(() => taRef.current?.focus(), 30)
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, close])

  if (!open || readonly) return null

  const submit = () => {
    const brief = requirements.trim()
    if (!links.length && !brief) {
      setHint('先写一句你的要求，或粘贴至少一条链接；也可以直接关掉，用文字告诉我攻略要点。')
      taRef.current?.focus()
      return
    }
    // 需求 + 链接合成一条用户消息：服务端 URL 预扫描读链接，模型同时看到需求。
    // 不在这里截断链接：超出单批上限由 report.skipped 明确提示。
    const content = [brief, links.map(link => link.raw).join('\n')]
      .filter(Boolean)
      .join('\n\n')
    onSend(content)
    setText('')
    setRequirements('')
    close()
  }

  const pasteInstead = () => {
    close()
    setPasteMode(true)
    focusComposer()
    toast('把攻略正文粘贴到输入框，发给我就行', 'info')
  }

  return (
    <div className="import-scrim" role="presentation" onClick={close}>
      <div
        className="import-dialog guide-links-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="需求与参考攻略链接"
        onClick={event => event.stopPropagation()}
      >
        <header className="imp-head">
          <div>
            <h2>需求 + 参考攻略</h2>
            <p>
              先写你的要求，再把小红书「分享 → 复制链接」得到的链接粘进来；
              两者会作为一条消息一起发给 agent。链接由服务端读取正文和首屏评论，
              只当线索；票价、班次、营业时间仍以工具核实为准。
            </p>
          </div>
          <button className="icon-btn" type="button" aria-label="关闭需求与参考攻略" onClick={close}>
            <Icon name="x" />
          </button>
        </header>

        <div className="imp-pane">
          <label className="imp-field">
            <span>你的要求（可选）</span>
            <textarea
              rows={3}
              value={requirements}
              placeholder="例如：11 月去，2 人，3 天，从成都出发，想轻松一点；没有的项留空，agent 会再问。"
              onChange={event => {
                setRequirements(event.target.value)
                setHint(null)
              }}
            />
          </label>
          <p className="gl-note">
            写清日期 / 人数 / 天数 / 出发地 / 交通 / 忌口，开场卡就只问剩下的；
            给出 4 类以上具体信息时，agent 会直接开始调研，不再发 7 项卡。
          </p>
          <label className="imp-field">
            <span>分享链接（一行一条）</span>
            <textarea
              ref={taRef}
              rows={6}
              value={text}
              placeholder={
                'https://www.xiaohongshu.com/explore/xxxx?xsec_token=...\n' +
                'https://www.xiaohongshu.com/discovery/item/xxxx?xsec_token=...\n' +
                '没有小红书链接？也可以发马蜂窝、知乎、公众号链接'
              }
              onChange={event => {
                setText(event.target.value)
                setHint(null)
              }}
            />
          </label>

          <div className="gl-summary">
            <span>
              已识别 <strong>{links.length}</strong> 条 · 单批上限 {maxLinks}
            </span>
            {overflow && (
              <span className="gl-warn">
                超出 {links.length - maxLinks} 条会在对话里提示未读，可再发一批
              </span>
            )}
            {badCount > 0 && (
              <span className="gl-warn">
                {badCount} 条缺少 xsec_token，大概率打不开
              </span>
            )}
          </div>

          {links.length > 0 && (
            <div className="gl-list">
              {links.map((link, index) => (
                <div
                  className={`gl-row${link.missingToken ? ' bad' : link.kind === 'short' ? ' short' : ''}${index >= maxLinks ? ' over' : ''}`}
                  key={`${link.raw}-${index}`}
                >
                  <span className="gl-host">{link.host}</span>
                  <span className="gl-url" title={link.raw}>
                    {link.raw}
                  </span>
                  <span className="gl-badge">
                    {link.missingToken
                      ? '缺 xsec_token'
                      : link.kind === 'short'
                        ? '短链'
                        : link.kind === 'xhs'
                          ? '小红书'
                          : '网页'}
                  </span>
                </div>
              ))}
            </div>
          )}

          <p className="gl-note">
            小红书：一定要用 App / 网页的「分享 → 复制链接」，不要删 <code>?</code> 后面的参数；
            token 会过期，失败时重新分享一条即可。抓不到也可以直接粘贴正文。
          </p>
          {hint && (
            <div className="ask-hint" role="status">
              <Icon name="info" /> {hint}
            </div>
          )}
        </div>

        <footer className="gl-foot">
          <button type="button" className="gl-paste" onClick={pasteInstead}>
            <Icon name="download" /> 链接打不开？粘贴正文
          </button>
          <button type="button" className="btn btn-sm" onClick={close}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={sending || (!links.length && !requirements.trim())}
            onClick={submit}
          >
            {sending ? <span className="spinner spinner-xs" /> : <Icon name="quote" />}
            {links.length ? '发送需求并读取链接' : '发送要求'}
          </button>
        </footer>
      </div>
    </div>
  )
}
