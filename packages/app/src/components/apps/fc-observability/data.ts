import { usePanelTarget } from '../use-panel-target'
import { useEffect, useRef, useState } from 'react'
import { getBackend } from '@/lib/backend'
import type { AppFcEntry, AppFcQuery } from '@/lib/backend/types'

export type FcWindow = Pick<AppFcQuery, 'from' | 'to'>

export interface FcData {
  items: AppFcEntry[]
  cursor: string | null
  status: 'loading' | 'ready' | 'not_collected' | 'forbidden' | 'unavailable' | 'error'
  partial: boolean
}

const LOADING: FcData = { items: [], cursor: null, status: 'loading', partial: false }

export function useFcData(appId: string, query: AppFcQuery, pages = 1, revision = 0) {
  const target = usePanelTarget(appId)
  const serialized = JSON.stringify(query)
  const key = JSON.stringify([target, serialized, pages, revision])
  const [result, setResult] = useState<{ key: string; data: FcData }>()
  const loadMore = useRef<() => void>(() => {})
  const data = result?.key === key ? result.data : LOADING

  useEffect(() => {
    let current = true
    let busy = false
    const params: AppFcQuery = JSON.parse(serialized)
    let data: FcData = LOADING
    async function read(count: number) {
      if (!current || busy) return
      busy = true
      const next: FcData = { ...data, items: [...data.items], status: 'ready' }
      try {
        for (let index = 0; index < count; index++) {
          const page = await getBackend().apps.readAppFcObservability(target, {
            ...params, limit: 100, ...(next.cursor ? { cursor: next.cursor } : {}),
          })
          if (!current) return
          next.items.push(...page.items)
          next.cursor = page.nextCursor
          next.partial = page.truncated
          if (page.status === 'not_collected') next.status = 'not_collected'
          if (!next.cursor) break
        }
      } catch (error) {
        const status = (error as { status?: number } | null)?.status
        next.status = status === 401 || status === 403 ? 'forbidden'
          : status === 404 || status === 502 || status === 503 ? 'unavailable' : 'error'
        next.partial = next.items.length > 0
      } finally {
        busy = false
      }
      if (current) {
        data = next
        setResult({ key, data })
      }
    }
    loadMore.current = () => { if (data.cursor) void read(pages) }
    void read(pages)
    return () => { current = false }
  }, [target, key, pages, serialized])

  return { data, onMore: () => loadMore.current() }
}

export function recentWindow(minutes: number): FcWindow {
  const end = Math.floor(Date.now() / 1000) * 1000
  return { from: secondsIso(end - minutes * 60_000), to: secondsIso(end) }
}

export function secondsIso(value: number): string {
  return new Date(value).toISOString().replace('.000Z', 'Z')
}

const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const dateTime = new Intl.DateTimeFormat(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })

export function windowClock(window: FcWindow) {
  const crossesDate = new Date(window.from).toDateString() !== new Date(window.to).toDateString()
  const formatter = crossesDate ? dateTime : time
  return (value: string | number) => formatter.format(new Date(value))
}

export function formatMs(value: number | undefined) {
  if (value === undefined) return '—'
  return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Number(value.toFixed(2))} ms`
}

export function formatBytes(value: number | undefined) {
  if (value === undefined) return '—'
  if (value >= 1e9) return `${Number((value / 1e9).toFixed(2))} GB`
  if (value >= 1e6) return `${Number((value / 1e6).toFixed(2))} MB`
  if (value >= 1e3) return `${Number((value / 1e3).toFixed(2))} KB`
  return `${value} B`
}

export function percentile(values: (number | undefined)[], nth: number) {
  const sorted = values.filter((value): value is number => value !== undefined).sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * nth) - 1]
}
