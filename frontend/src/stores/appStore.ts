import { create } from 'zustand'
import { api } from '../api/client'
import type { AppConfig, ClientConfig } from '../types'
import { useUiStore } from './uiStore'

const CACHE_KEY = 'tp:clientConfig'
const OVERRIDE_KEY = 'tp:clientConfigOverride'

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : null
  } catch {
    return null
  }
}

/** 按组浅合并：copy / flags / timings 各自覆盖，未知组丢弃。 */
export function mergeClientConfig(
  base: ClientConfig | null | undefined,
  override: Partial<ClientConfig> | null | undefined,
): ClientConfig | null {
  if (!base) return (override as ClientConfig) || null
  if (!override) return base
  return {
    copy: { ...base.copy, ...(override.copy || {}) },
    flags: { ...base.flags, ...(override.flags || {}) },
    timings: { ...base.timings, ...(override.timings || {}) },
  }
}

function applyPlaceholder(config: ClientConfig | null) {
  const text = config?.copy?.composerPlaceholder
  if (!text) return
  const ui = useUiStore.getState()
  if (!ui.pasteMode) ui.setComposerPlaceholder(text)
}

const cached = readJson<ClientConfig>(CACHE_KEY)
const initialOverride = readJson<ClientConfig>(OVERRIDE_KEY)

interface AppState {
  config: AppConfig | null
  configError: string | null
  loadConfig: (force?: boolean) => Promise<AppConfig | null>
  refreshConfig: () => Promise<AppConfig | null>
  /** F12：服务端文案 / 开关 / 时长；已合并本地调试覆盖 */
  clientConfig: ClientConfig | null
  clientConfigOverride: ClientConfig | null
  loadClientConfig: (force?: boolean) => Promise<ClientConfig | null>
  setClientConfigOverride: (patch: ClientConfig | null) => void
}

export const useAppStore = create<AppState>((set, get) => ({
  config: null,
  configError: null,
  loadConfig: async (force = false) => {
    if (!force && get().config) return get().config
    try {
      const config = await api.config()
      set({ config, configError: null })
      return config
    } catch (err) {
      set({ configError: err instanceof Error ? err.message : String(err) })
      return null
    }
  },
  refreshConfig: async () => get().loadConfig(true),

  clientConfig: mergeClientConfig(cached, initialOverride),
  clientConfigOverride: initialOverride,
  loadClientConfig: async force => {
    if (!force && get().clientConfig) {
      applyPlaceholder(get().clientConfig)
      return get().clientConfig
    }
    let base: ClientConfig | null = readJson<ClientConfig>(CACHE_KEY)
    try {
      base = await api.clientConfig()
      localStorage.setItem(CACHE_KEY, JSON.stringify(base))
    } catch {
      // 网络失败就用上次缓存；没有缓存也不阻塞启动
    }
    const merged = mergeClientConfig(base, get().clientConfigOverride)
    set({ clientConfig: merged })
    applyPlaceholder(merged)
    return merged
  },
  setClientConfigOverride: patch => {
    try {
      if (patch) localStorage.setItem(OVERRIDE_KEY, JSON.stringify(patch))
      else localStorage.removeItem(OVERRIDE_KEY)
    } catch {
      /* 存储不可用时只改内存 */
    }
    const merged = mergeClientConfig(readJson<ClientConfig>(CACHE_KEY), patch)
    set({ clientConfigOverride: patch, clientConfig: merged })
    applyPlaceholder(merged)
  },
}))
