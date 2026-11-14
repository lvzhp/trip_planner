import { useEffect } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useTripStore } from '../stores/tripStore'
import { useUiStore } from '../stores/uiStore'
import { Icon } from '../lib/icons'
import { toast } from '../lib/toast'

/**
 * 移动端全局底部导航。
 *
 * 四个目的地：对话 / 行程 / 地图 / 我的。
 * 三个「模式」和桌面同一套 viewMode；对话是独立路由（/t/:id/chat），
 * 行程 / 地图共用 /t/:id，只是 viewMode 不同。
 * 不再有中央悬浮麦克风：语音入口后续放进输入框。
 */
export function MobileTabBar() {
  const location = useLocation()
  const navigate = useNavigate()
  const trip = useTripStore(s => s.trip)
  const viewMode = useUiStore(s => s.viewMode)
  const setViewMode = useUiStore(s => s.setViewMode)
  const path = location.pathname

  const isTrip = /^\/t\/[^/]+\/?$/.test(path)
  const isChat = /^\/t\/[^/]+\/chat\/?$/.test(path)
  const isMe = path === '/me'
  const visible = isTrip || isChat || isMe

  useEffect(() => {
    document.body.classList.toggle('has-mobile-tabbar', visible)
    return () => document.body.classList.remove('has-mobile-tabbar')
  }, [visible])

  if (!visible) return null

  const tripId = trip?.tripId
  const active = isChat ? 'chat' : isMe ? 'me' : viewMode === 'map' ? 'map' : viewMode === 'chat' ? 'chat' : 'plan'

  const needTrip = () => {
    if (tripId) return true
    toast('先从行程列表选一份行程', 'info')
    navigate('/')
    return false
  }
  const goChat = () => {
    if (needTrip()) navigate(`/t/${tripId}/chat`)
  }
  const goPlan = () => {
    if (!needTrip()) return
    setViewMode('both')
    if (!isTrip) navigate(`/t/${tripId}`)
  }
  const goMap = () => {
    if (!needTrip()) return
    setViewMode('map')
    if (!isTrip) navigate(`/t/${tripId}`)
  }

  return (
    <nav className="mobile-tabbar" aria-label="主导航">
      <button
        type="button"
        className={`mtab${active === 'chat' ? ' active' : ''}`}
        aria-current={active === 'chat' ? 'page' : undefined}
        onClick={goChat}
      >
        <Icon name="chat" />
        <span>对话</span>
      </button>
      <button
        type="button"
        className={`mtab${active === 'plan' ? ' active' : ''}`}
        aria-current={active === 'plan' ? 'page' : undefined}
        onClick={goPlan}
      >
        <Icon name="panelRight" />
        <span>行程</span>
      </button>
      <button
        type="button"
        className={`mtab${active === 'map' ? ' active' : ''}`}
        aria-current={active === 'map' ? 'page' : undefined}
        onClick={goMap}
      >
        <Icon name="map" />
        <span>地图</span>
      </button>
      <button
        type="button"
        className={`mtab${active === 'me' ? ' active' : ''}`}
        aria-current={active === 'me' ? 'page' : undefined}
        onClick={() => navigate('/me')}
      >
        <Icon name="user" />
        <span>我的</span>
      </button>
    </nav>
  )
}
