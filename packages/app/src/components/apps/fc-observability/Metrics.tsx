import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { AppFcInstanceMetric, AppFcInvocation } from '@/lib/backend/types'
import { FcChart, type ChartSeries } from './Chart'
import { formatBytes, formatMs, percentile, windowClock, useFcData, type FcWindow } from './data'
import { card, DataStatus, field } from './shared'

interface MetricProps {
  appId: string
  window: FcWindow
  revision: number
}

export function FunctionOverview({ appId, window, revision, onLogs }: MetricProps & {
  onLogs: (filter: 'all' | '5xx' | 'cold') => void
}) {
  const { t } = useTranslation()
  const result = useFcData(appId, { ...window, kind: 'invocations' }, 3, revision)
  const rows = result.data.items.filter((item): item is AppFcInvocation => item.kind === 'invocations')
  const count = rows.length
  const http = (items: AppFcInvocation[], family: number) =>
    items.filter((row) => Math.floor((row.statusCode ?? 0) / 100) === family).length
  const cold = (items: AppFcInvocation[]) => items.filter((row) => row.coldStart === true).length
  const p99 = (items: AppFcInvocation[]) => percentile(items.map((row) => row.executionMs), 0.99)
  const errorRate = (n: number, denominator: number) => denominator ? `${(n / denominator * 100).toFixed(1)}%` : '—'
  const start = Date.parse(window.from), end = Date.parse(window.to)
  const minutes = Math.max(1, Math.ceil((end - start) / (60 * 60_000)))
  const buckets: AppFcInvocation[][] = Array.from({ length: Math.ceil((end - start) / (minutes * 60_000)) }, () => [])
  for (const row of rows) {
    const index = Math.floor((Date.parse(row.ts) - start) / (minutes * 60_000))
    buckets[index]?.push(row)
  }
  const metrics = [
    { label: t('apps.observability.calls', 'Invocations'), value: String(count), sample: (items: AppFcInvocation[]) => items.length, action: 'all' },
    { label: 'HTTP 5xx', value: `${http(rows, 5)} · ${errorRate(http(rows, 5), rows.filter((row) => row.statusCode !== undefined).length)}`,
      sample: (items: AppFcInvocation[]) => http(items, 5), tone: 'error',
      note: `2xx ${http(rows, 2)} · 3xx ${http(rows, 3)} · 4xx ${http(rows, 4)}`, action: '5xx' },
    { label: t('apps.observability.executionP99', 'P99 execution time'), value: formatMs(p99(rows)), sample: p99,
      format: (value: number) => formatMs(value),
      note: `P90 ${formatMs(percentile(rows.map((row) => row.executionMs), 0.9))}` },
    { label: t('apps.observability.coldStarts', 'Cold starts'), value: `${cold(rows)} · ${errorRate(cold(rows), rows.filter((row) => row.coldStart !== undefined).length)}`,
      sample: cold, tone: 'secondary', action: 'cold',
      note: `P99 ${formatMs(percentile(rows.map((row) => row.coldStartMs), 0.99))}` },
  ] as const
  const incomplete = result.data.partial || Boolean(result.data.cursor)
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap justify-between gap-2">
        <h3 className="text-sm font-semibold">{t('apps.observability.overview', 'Function overview')}</h3>
        <span className="text-[11px] text-muted-foreground">
          {incomplete
            ? t('apps.observability.loadedOnly', 'Loaded invocations only')
            : t('apps.observability.buckets', 'Invocation records · {{minutes}} min buckets', { minutes })}
        </span>
      </div>
      {count > 0 && (
        <>
          <div className="grid gap-2.5 @md:grid-cols-2">
            {metrics.map((metric) => (
              <article key={metric.label} className={cn(card, 'space-y-1 p-3')}>
                <h4 className="text-[13px] font-medium">{metric.label}</h4>
                <p className="font-mono text-lg font-semibold">{metric.value}</p>
                <FcChart label={metric.label} window={window} format={'format' in metric ? metric.format : (n) => String(Math.round(n))} series={[{
                  label: metric.label, tone: 'tone' in metric ? metric.tone : undefined,
                  points: buckets.map((bucket, index) => ({
                    ts: start + index * minutes * 60_000,
                    value: incomplete && !bucket.length ? undefined : metric.sample(bucket),
                  })),
                }]} />
                <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-1 text-[11px] text-muted-foreground">
                  <span>{'note' in metric && metric.note}</span>
                  {'action' in metric && (
                    <Button type="button" size="sm" variant="ghost" className="h-7 px-2" onClick={() => onLogs(metric.action)}>
                      {t('apps.observability.viewInvocations', 'View invocations')}
                    </Button>
                  )}
                </div>
              </article>
            ))}
          </div>
          <div className={cn(card, 'grid grid-cols-2 gap-3 p-3 text-xs @lg:grid-cols-3')}>
            <div><p className="text-muted-foreground">{t('apps.observability.scheduleP99', 'P99 scheduling time')}</p><b className="font-mono">{formatMs(percentile(rows.map((row) => row.scheduleMs), 0.99))}</b></div>
            <div><p className="text-muted-foreground">{t('apps.observability.functionErrors', 'Function errors')}</p><b className="font-mono">{rows.filter((row) => row.functionError).length}</b></div>
            <div><p className="text-muted-foreground">{t('apps.observability.platform', 'Platform errors and throttling')}</p><b>{t('apps.observability.cloudMonitor', 'CloudMonitor not connected')}</b></div>
          </div>
        </>
      )}
      <DataStatus {...result} />
    </div>
  )
}

export function InstanceMetrics(props: MetricProps & {
  instanceId: string
  onInstance: (instance: string) => void
  marker: AppFcInvocation | null
  onReturn: () => void
}) {
  const { t } = useTranslation()
  const options = useFcData(props.appId, { ...props.window, kind: 'instance-metrics' }, 1, props.revision)
  const ids = [...new Set(options.data.items.flatMap((item) => item.kind === 'instance-metrics' ? [item.instanceId] : []))]
  const id = props.instanceId || ids[0] || ''
  const listId = useId()
  const inputRef = useId()
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t('apps.observability.instanceMetrics', 'Instance metrics')}</h3>
        <form className="flex min-w-0 flex-wrap gap-1" onSubmit={(event) => {
          event.preventDefault()
          props.onInstance(String(new FormData(event.currentTarget).get('instance') ?? '').trim())
        }}>
          <label className="sr-only" htmlFor={inputRef}>{t('apps.observability.instanceId', 'Instance ID')}</label>
          <input key={id} id={inputRef} name="instance" list={listId} defaultValue={id} maxLength={1024} placeholder={t('apps.observability.instanceId', 'Instance ID')} className={field} />
          <datalist id={listId}>{ids.map((value) => <option value={value} key={value} />)}</datalist>
          <Button type="submit" variant="outline" size="sm" className="h-8">
            {t('apps.observability.apply', 'Apply')}
          </Button>
        </form>
      </div>
      {id ? <InstanceChart key={id} {...props} instanceId={id} /> : <DataStatus {...options} />}
    </div>
  )
}

type Metric = 'cpu' | 'memory' | 'concurrency' | 'network'
type MetricField = keyof Omit<AppFcInstanceMetric, 'ts' | 'kind' | 'instanceId'>
const maxValue = (items: AppFcInstanceMetric[], metric: MetricField): number | undefined =>
  items.reduce<number | undefined>((max, item) => {
    const value = item[metric]
    return value === undefined ? max : Math.max(max ?? value, value)
  }, undefined)

function InstanceChart({ appId, window, revision, instanceId, marker, onReturn }: MetricProps & {
  instanceId: string
  marker: AppFcInvocation | null
  onReturn: () => void
}) {
  const { t } = useTranslation()
  const [metric, setMetric] = useState<Metric>('cpu')
  const [cumulative, setCumulative] = useState(false)
  const result = useFcData(appId, { ...window, kind: 'instance-metrics', instanceId }, 3, revision)
  const rows = result.data.items
    .filter((item): item is AppFcInstanceMetric => item.kind === 'instance-metrics')
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
  const config = {
    cpu: { label: t('apps.observability.cpu', 'vCPU usage'), usage: 'cpuPercent', limit: 'cpuQuotaPercent', format: (n: number) => `${Number((n / 100).toFixed(2))} vCPU` },
    memory: { label: t('apps.observability.memory', 'Memory'), usage: 'memoryUsageMB', limit: 'memoryLimitMB', format: (n: number) => `${Number(n.toFixed(1))} MB` },
    concurrency: { label: t('apps.observability.concurrency', 'Concurrent requests'), usage: 'concurrentRequests', limit: undefined, format: (n: number) => String(Math.round(n)) },
    network: { label: t('apps.observability.network', 'Network'), usage: cumulative ? 'rxTotalBytes' : 'rxBytes', limit: undefined, format: formatBytes },
  } as const
  const selected = config[metric]
  const toPoints = (key: MetricField): ChartSeries['points'] => rows.flatMap((row, index) => {
    const ts = Date.parse(row.ts)
    const previous = rows[index - 1]
    const cadenceMs = (row.agePeriodSeconds ?? previous?.agePeriodSeconds ?? 0) * 1000
    const point = { ts, value: row[key] }
    if (previous && cadenceMs > 0 && ts - Date.parse(previous.ts) > cadenceMs * 1.5) {
      return [{ ts: ts - cadenceMs, value: undefined }, point]
    }
    return [point]
  })
  const inbound = t('apps.observability.inbound', 'Inbound')
  const outbound = t('apps.observability.outbound', 'Outbound')
  const quota = t('apps.observability.quota', 'Quota')
  const series: ChartSeries[] = [{ label: metric === 'network' ? inbound : selected.label, points: toPoints(selected.usage) }]
  if (metric === 'network') {
    series.push({ label: outbound, points: toPoints(cumulative ? 'txTotalBytes' : 'txBytes'), tone: 'secondary' })
  } else if (selected.limit && maxValue(rows, selected.limit) !== undefined) {
    series.push({ label: quota, points: toPoints(selected.limit), tone: 'secondary' })
  }
  const hasSeriesData = series.some((line) => line.points.some((point) => point.value !== undefined))
  const limit = selected.limit
  const utilization = limit ? rows.reduce<number | undefined>((max, row) => {
    const used = row[selected.usage], total = row[limit]
    return used === undefined || total === undefined || total <= 0 ? max : Math.max(max ?? 0, used / total * 100)
  }, undefined) : undefined
  const cadence = [...new Set(rows.flatMap((row) => row.agePeriodSeconds === undefined ? [] : [row.agePeriodSeconds]))].sort((a, b) => a - b)
  const markerName = t('apps.observability.selectedInvocation', 'Selected invocation')
  const requestStart = marker ? Date.parse(marker.startedAt ?? marker.ts) : NaN
  const markerTs = marker && (requestStart < Date.parse(window.from) || requestStart >= Date.parse(window.to))
    ? marker.ts : marker?.startedAt ?? marker?.ts
  return (
    <div className="space-y-3">
      {rows.length > 0 && (
        <>
          <div className="grid grid-cols-2 gap-2 @xl:grid-cols-4">
            {(Object.keys(config) as Metric[]).map((key) => {
              const item = config[key]
              const peak = maxValue(rows, item.usage)
              const out = key === 'network' ? maxValue(rows, cumulative ? 'txTotalBytes' : 'txBytes') : undefined
              return (
                <button type="button" key={key} aria-pressed={metric === key} onClick={() => setMetric(key)}
                  className={cn(card, 'space-y-1 px-2.5 py-2 text-left outline-none hover:bg-selected/50 focus-visible:ring-2 focus-visible:ring-ring', metric === key && 'bg-selected')}>
                  <span className="block text-xs text-muted-foreground">{item.label}</span>
                  <span className="block break-words font-mono text-sm font-semibold">{peak === undefined ? '—' : item.format(peak)}{out !== undefined && ` / ${formatBytes(out)}`}</span>
                </button>
              )
            })}
          </div>
          <div className={cn(card, 'space-y-2 p-3')}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-[13px] font-medium">{selected.label}</h4>
              <span className="text-[11px] text-muted-foreground">
                {cadence.length
                  ? t('apps.observability.cadence', 'Native interval · {{seconds}} s', { seconds: cadence.join(' / ') })
                  : t('apps.observability.rawSamples', 'Native samples')}
              </span>
            </div>
            {metric === 'network' && (
              <select aria-label={t('apps.observability.networkMode', 'Network aggregation')} className={field}
                value={cumulative ? 'cumulative' : 'sample'} onChange={(event) => setCumulative(event.target.value === 'cumulative')}>
                <option value="sample">{t('apps.observability.intervalTraffic', 'Per sample · bytes')}</option>
                <option value="cumulative">{t('apps.observability.totalTraffic', 'Since instance start · bytes')}</option>
              </select>
            )}
            {hasSeriesData ? <FcChart label={selected.label} window={window} series={series} format={selected.format}
              marker={markerTs ? { ts: markerTs, label: markerName } : undefined} /> : (
              <p className="py-4 text-xs text-muted-foreground" role="status">{t('apps.observability.noData', 'No data in this time window.')}</p>
            )}
            {hasSeriesData && <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
              {series.map((line) => <span className="inline-flex items-center gap-1.5" key={line.label}><i className={cn('inline-block w-3 border-t-2', line.tone ? 'border-[var(--chart-4)]' : 'border-[var(--chart-2)]')} />{line.label}</span>)}
              {utilization !== undefined && <span>{t('apps.observability.utilization', 'Peak utilization {{percent}}%', { percent: Math.round(utilization) })}</span>}
              {markerTs && <span className="inline-flex items-center gap-1.5"><i className="inline-block w-3 border-t border-dashed border-foreground" />{markerName}</span>}
            </div>}
          </div>
        </>
      )}
      {marker && markerTs && (
        <div className={cn(card, 'flex flex-wrap items-center justify-between gap-2 p-2.5')}>
          <span className="min-w-0 break-all font-mono text-xs">{marker.statusCode ?? ''} {marker.path ?? marker.requestId} · {windowClock(window)(markerTs)}</span>
          <Button type="button" variant="ghost" size="sm" onClick={onReturn}>
            {t('apps.observability.returnInvocation', 'Return to invocation')}
          </Button>
        </div>
      )}
      <DataStatus {...result} />
    </div>
  )
}
