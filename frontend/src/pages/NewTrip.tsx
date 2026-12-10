import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useListStore } from '../stores/listStore'
import { useUiStore } from '../stores/uiStore'
import { Icon } from '../lib/icons'
import { toast } from '../lib/toast'

const SUGGESTIONS = [
  '马上五一了，我想去新疆旅游，给个推荐路线',
  '端午想找个周末去安吉自驾，别太赶',
  '带爸妈去大理 5 天，节奏慢一点',
]

/**
 * 新建行程入口（N3）：先问目的地，首次发送才创建 trip。
 * 之前直接 createTrip('未命名行程') 进工作台，地图会落在默认视野，
 * 用户从头到尾没被问过「去哪、几天、几个人」。
 */
export function NewTrip() {
  const navigate = useNavigate()
  const createTrip = useListStore(s => s.createTrip)
  const theme = useUiStore(s => s.theme)
  const toggleTheme = useUiStore(s => s.toggleTheme)
  const setPendingPrompt = useUiStore(s => s.setPendingPrompt)
  const [text, setText] = useState('')
  const [creating, setCreating] = useState(false)
  const taRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    document.body.classList.add('list-page')
    document.body.classList.remove('workbench-page')
    taRef.current?.focus()
    return () => document.body.classList.remove('list-page')
  }, [])

  const submit = async () => {
    const content = text.trim()
    if (!content || creating) return
    setCreating(true)
    // 标题只做列表里的第一眼识别，真正的目的地交给首条指令
    const title = content.replace(/\s+/g, ' ').slice(0, 18)
    const id = await createTrip(title)
    setCreating(false)
    if (!id) {
      toast('创建行程失败，请重试', 'xCircle')
      return
    }
    setPendingPrompt(content, id)
    navigate(`/t/${id}/chat`)
  }

  return (
    <div className="new-trip-page">
      <header className="list-topbar">
        <Link className="topbar-brand" to="/">
          <span className="logo"><Icon name="logo" /></span>
          Trace Planner
        </Link>
        <span className="spacer" />
        <button className="icon-btn" type="button" aria-label="切换深色模式" onClick={toggleTheme}>
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
        </button>
      </header>
      <main className="new-trip-main">
        <div className="chat-empty new-trip-empty">
          <span className="ce-logo"><Icon name="logo" /></span>
          <h2>先说说这次想去哪</h2>
          <p>目的地、几天、和谁、节奏偏好，一句话就够。说完我再开始检索地点和排行程。</p>
          <div className="ce-suggestions">
            {SUGGESTIONS.map(s => (
              <button key={s} type="button" onClick={() => { setText(s); taRef.current?.focus() }}>
                {s}
              </button>
            ))}
          </div>
          <form
            className="new-trip-composer"
            onSubmit={event => {
              event.preventDefault()
              void submit()
            }}
          >
            <textarea
              ref={taRef}
              rows={3}
              value={text}
              placeholder="例如：十月去川西 6 天，两个人，想自驾，不要太赶"
              onChange={event => setText(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  void submit()
                }
              }}
            />
            <button className="btn btn-primary" type="submit" disabled={creating || !text.trim()}>
              <Icon name="send" /> {creating ? '正在创建…' : '开始规划'}
            </button>
          </form>
          <p className="new-trip-note">首次发送后才会创建这份行程，不会先生成一份空行程。</p>
        </div>
      </main>
    </div>
  )
}
