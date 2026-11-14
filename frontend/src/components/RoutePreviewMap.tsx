import { useEffect, useRef, useState } from 'react'
import type { PreviewLeg, PreviewStop, RoutePreviewOption } from '../types'
import { useAppStore } from '../stores/appStore'

type MapMode = 'loading' | 'amap' | 'leaflet' | 'svg'

/** 同一个 AMap JS SDK 只加载一次（主地图与预览卡共用）。 */
let amapPromise: Promise<any> | null = null

async function loadAmap(key: string, securityCode?: string): Promise<any> {
  if (!amapPromise) {
    amapPromise = (async () => {
      if (securityCode) {
        ;(window as any)._AMapSecurityConfig = { securityJsCode: securityCode }
      }
      const mod = await import('@amap/amap-jsapi-loader')
      const loader = (mod as any).default || mod
      return loader.load({ key, version: '2.0', plugins: [] })
    })().catch(error => {
      amapPromise = null
      throw error
    })
  }
  return amapPromise
}

function darkTheme(): boolean {
  return document.documentElement.dataset.theme === 'dark'
}

function legPath(leg: PreviewLeg, stops: PreviewStop[]): [number, number][] {
  if (leg.polyline && leg.polyline.length > 1) {
    return leg.polyline
      .filter(point => Array.isArray(point) && point.length >= 2)
      .map(point => [Number(point[0]), Number(point[1])] as [number, number])
  }
  const from = stops.find(stop => stop.name === leg.fromName)
  const to = stops.find(stop => stop.name === leg.toName)
  return from && to
    ? ([[from.lng, from.lat], [to.lng, to.lat]] as [number, number][])
    : []
}

/** 把逐段路线合成一条连续折线：相邻段端点不接时用共享景点坐标补上。 */
function routePath(option: RoutePreviewOption): [number, number][] {
  const out: [number, number][] = []
  const push = (lng: number, lat: number) => {
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return
    const last = out[out.length - 1]
    if (last && Math.abs(last[0] - lng) < 1e-7 && Math.abs(last[1] - lat) < 1e-7) return
    out.push([lng, lat])
  }
  const far = (a: [number, number], b: [number, number]) =>
    Math.abs(a[0] - b[0]) > 0.0004 || Math.abs(a[1] - b[1]) > 0.0004

  option.legs.forEach((leg, index) => {
    const path = legPath(leg, option.stops)
    if (!path.length) return
    if (!out.length) {
      const start = option.stops[0]
      if (start && far([start.lng, start.lat], path[0])) push(start.lng, start.lat)
    } else {
      const last = out[out.length - 1]
      if (far(last, path[0])) {
        const stop = option.stops[index]
        if (stop) push(stop.lng, stop.lat)
      }
    }
    path.forEach(([lng, lat]) => push(lng, lat))
  })
  const end = option.stops[option.stops.length - 1]
  if (end && out.length && far(out[out.length - 1], [end.lng, end.lat])) {
    push(end.lng, end.lat)
  }
  return out
}

function buildAmap(AMap: any, host: HTMLElement, option: RoutePreviewOption, onReady: (map: any) => void) {
  host.innerHTML = ''
  const first = option.stops[0]
  const map = new AMap.Map(host, {
    zoom: 5,
    center: first ? [first.lng, first.lat] : [87, 44],
    viewMode: '2D',
    mapStyle: darkTheme() ? 'amap://styles/dark' : 'amap://styles/normal',
    showLabel: true,
    dragEnable: true,
    zoomEnable: true,
    doubleClickZoom: true,
    scrollWheel: true,
  })
  const overlays: any[] = []
  const path = routePath(option)
  if (path.length > 1) {
    overlays.push(
      new AMap.Polyline({
        path,
        strokeColor: '#2f7d6d',
        strokeWeight: 5,
        strokeOpacity: 0.85,
        lineJoin: 'round',
        lineCap: 'round',
        showDir: false,
      }),
    )
  }
  option.stops.forEach((stop, index) => {
    overlays.push(
      new AMap.Marker({
        position: [stop.lng, stop.lat],
        anchor: 'center',
        zIndex: 120,
        content: `<div class="rp-marker${index === 0 ? ' start' : ''}${
          index === option.stops.length - 1 ? ' end' : ''
        }">${index + 1}</div>`,
      }),
    )
  })
  if (overlays.length) map.add(overlays)
  window.setTimeout(() => {
    try {
      if (overlays.length) map.setFitView(overlays, false, [36, 36, 36, 36])
    } catch {
      /* ignore */
    }
  }, 60)
  onReady(map)
}

function buildLeaflet(L: any, host: HTMLElement, option: RoutePreviewOption, onReady: (map: any) => void) {
  host.innerHTML = ''
  const map = L.map(host, {
    zoomControl: false,
    attributionControl: false,
    scrollWheelZoom: true,
    touchZoom: true,
    dragging: true,
  })
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 18,
    attribution: '&copy; OpenStreetMap',
  }).addTo(map)
  const bounds: [number, number][] = []
  const path = routePath(option).map(point => [point[1], point[0]] as [number, number])
  if (path.length > 1) {
    L.polyline(path, { color: '#2f7d6d', weight: 5, opacity: 0.85 }).addTo(map)
    bounds.push(...path)
  }
  option.stops.forEach((stop, index) => {
    const icon = L.divIcon({
      className: 'rp-leaflet-marker',
      html: `<div class="rp-marker${index === 0 ? ' start' : ''}${
        index === option.stops.length - 1 ? ' end' : ''
      }">${index + 1}</div>`,
      iconSize: [24, 24],
      iconAnchor: [12, 12],
    })
    L.marker([stop.lat, stop.lng], { icon }).addTo(map)
    bounds.push([stop.lat, stop.lng])
  })
  ;(map as any).__fitBounds = bounds
  if (bounds.length === 1) map.setView(bounds[0], 11)
  else if (bounds.length > 1) map.fitBounds(bounds, { padding: [28, 28] })
  window.setTimeout(() => {
    try {
      map.invalidateSize()
    } catch {
      /* ignore */
    }
  }, 60)
  onReady(map)
}

function SvgRoutePreview({ option }: { option: RoutePreviewOption }) {
  const width = 320
  const height = 190
  const padding = 30
  const stops = option.stops.filter(
    stop => Number.isFinite(stop.lng) && Number.isFinite(stop.lat),
  )
  if (stops.length < 2) {
    return <div className="rpm-empty">没有可画的坐标</div>
  }
  const lngs = stops.map(stop => stop.lng)
  const lats = stops.map(stop => stop.lat)
  const minLng = Math.min(...lngs)
  const maxLng = Math.max(...lngs)
  const minLat = Math.min(...lats)
  const maxLat = Math.max(...lats)
  const spanLng = maxLng - minLng || 0.01
  const spanLat = maxLat - minLat || 0.01
  const project = (lng: number, lat: number): [number, number] => [
    padding + ((lng - minLng) / spanLng) * (width - padding * 2),
    height - padding - ((lat - minLat) / spanLat) * (height - padding * 2),
  ]
  const paths = [
    routePath(option)
      .map(([lng, lat]) => project(lng, lat).join(','))
      .join(' '),
  ].filter(Boolean)
  return (
    <svg className="rpm-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="路线示意图">
      {paths.map((points, index) => (
        <polyline
          key={index}
          points={points}
          fill="none"
          stroke="var(--primary)"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity="0.85"
        />
      ))}
      {stops.map((stop, index) => {
        const [x, y] = project(stop.lng, stop.lat)
        return (
          <g key={`${stop.name}-${index}`}>
            <circle cx={x} cy={y} r="9" fill="var(--primary)" />
            <text x={x} y={y + 3.4} textAnchor="middle" fontSize="9" fontWeight="700" fill="#fff">
              {index + 1}
            </text>
          </g>
        )
      })}
    </svg>
  )
}

/**
 * 对话内路线预览小地图：优先高德 JS API，失败回落 Leaflet/OSM，再失败画 SVG 示意。
 * 不联动主地图，不写 Trip；只读。
 */
export function RoutePreviewMap({ option }: { option: RoutePreviewOption }) {
  const config = useAppStore(state => state.config)
  const hostRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<any>(null)
  const [mode, setMode] = useState<MapMode>('loading')

  useEffect(() => {
    let disposed = false
    const host = hostRef.current
    if (!host) return

    const fallbackSvg = () => {
      if (!disposed) setMode('svg')
    }

    const init = async () => {
      const key = config?.amapJsKey
      if (key) {
        try {
          const AMap = await loadAmap(key, config?.amapJsSecurityCode)
          if (disposed) return
          setMode('amap')
          buildAmap(AMap, host, option, map => {
            mapRef.current = map
          })
          return
        } catch (error) {
          console.warn('预览高德地图加载失败，回落 OSM', error)
        }
      }
      try {
        const mod = await import('leaflet')
        const L = (mod as any).default || mod
        if (disposed) return
        setMode('leaflet')
        buildLeaflet(L, host, option, map => {
          mapRef.current = map
        })
        return
      } catch (error) {
        console.warn('预览 OSM 加载失败，回落 SVG', error)
      }
      fallbackSvg()
    }

    void init()
    return () => {
      disposed = true
      try {
        mapRef.current?.destroy?.()
        mapRef.current?.remove?.()
      } catch {
        /* ignore */
      }
      mapRef.current = null
      host.innerHTML = ''
    }
    // option 由父组件用 key 强制重挂；这里只依赖关键字段
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [option.optionId, config?.amapJsKey])

  return (
    <div className={`route-preview-map mode-${mode}`}>
      <div className="rpm-host" ref={hostRef} />
      {mode === 'svg' && <SvgRoutePreview option={option} />}
      {(mode === 'amap' || mode === 'leaflet') && (
        <div className="rpm-controls" role="group" aria-label="地图缩放">
          <button
            type="button"
            aria-label="放大地图"
            onClick={() => mapRef.current?.zoomIn?.()}
          >
            +
          </button>
          <button
            type="button"
            aria-label="缩小地图"
            onClick={() => mapRef.current?.zoomOut?.()}
          >
            −
          </button>
          <button
            type="button"
            aria-label="适应全部路线"
            onClick={() => {
              if (mode === 'amap') mapRef.current?.setFitView?.()
              else {
                const bounds = mapRef.current?.__fitBounds
                if (bounds?.length) mapRef.current?.fitBounds?.(bounds, { padding: [28, 28] })
              }
            }}
          >
            ⤢
          </button>
        </div>
      )}
      <span className={`rpm-provider${mode === 'svg' ? ' fallback' : ''}`}>
        {mode === 'amap' ? '高德地图' : mode === 'leaflet' ? 'OpenStreetMap' : mode === 'loading' ? '加载地图…' : '路线示意'}
      </span>
    </div>
  )
}
