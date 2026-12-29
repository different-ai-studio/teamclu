import { usePanelTarget } from './use-panel-target'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { RotateCcw } from 'lucide-react'
import { Tabs } from 'radix-ui'
import { Button } from '@/components/ui/button'
import { getBackend } from '@/lib/backend'
import type { AppRdsObservability, AppRdsSeries, AppRdsWindow } from '@/lib/backend/types'
import { FcChart, type ChartSeries } from './fc-observability/Chart'
import { secondsIso } from './fc-observability/data'
import { card, FcTab, field } from './fc-observability/shared'
import { RdsSlowQueries } from './rds-observability/RdsSlowQueries'

const MINUTE = 60_000
const WINDOWS = [15, 60, 360]

function recentWindow(minutes: number): AppRdsWindow {
  const end = Math.floor(Date.now() / MINUTE) * MINUTE
  return { from: secondsIso(end - minutes * MINUTE), to: secondsIso(end) }
}

function localInput(iso: string) {
  const date = new Date(iso)
  return new Date(date.getTime() - date.getTimezoneOffset() * MINUTE).toISOString().slice(0, 16)
}

function asChartSeries(series: AppRdsSeries): ChartSeries['points'] {
  const points: ChartSeries['points'] = []
  const gap = (series.granularitySeconds ?? 0) * 1_000
  for (const point of series.points) {
    const ts = Date.parse(point.at)
    const previous = points[points.length - 1]
    if (previous && gap && ts - previous.ts > gap * 1.5) {
      points.push({ ts: previous.ts + gap, value: undefined })
    }
    points.push({ ts, value: point.value })
  }
  return points
}

function RdsMetrics({ observation }: { observation: AppRdsObservability }) {
  const { t, i18n } = useTranslation()
  const { capacity, metrics } = observation
  const labels: Record<string, string> = {
    cpu: 'CPU',
    actual_rcu: t('apps.observability.rds.actualRcu', 'Actual RCU'),
    memory: t('apps.observability.rds.memory', 'Memory'),
    iops: 'IOPS',
    connections: t('apps.observability.rds.connections', 'Connections'),
    active_connections: t('apps.observability.rds.activeConnections', 'Active connections'),
    waiting_connections: t('apps.observability.rds.waitingConnections', 'Waiting connections'),
    waiting_transactions: t('apps.observability.rds.waitingTransactions', 'Waiting transactions'),
  }
  const numbers = new Intl.NumberFormat(i18n?.language, { maximumFractionDigits: 2 })
  return (
    <div className="space-y-3">
      <dl className="flex flex-wrap gap-x-6 gap-y-2 rounded-lg border border-border bg-paper px-3 py-2 text-xs">
        <div>
          <dt className="text-muted-foreground">{t('apps.observability.rds.sharedInstance', 'Shared RDS instance')}</dt>
          <dd className="font-mono">{metrics.instanceId}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t('apps.observability.rds.currentCapacity', 'Current capacity limits')}</dt>
          <dd className="font-mono">{capacity.min === null ? '—' : numbers.format(capacity.min)}–{capacity.max === null ? '—' : numbers.format(capacity.max)} RCU</dd>
        </div>
      </dl>
      {metrics.unavailable.includes('disk_latency') && (
        <p className="text-xs text-muted-foreground">{t('apps.observability.rds.diskLatencyUnavailable', 'Disk latency unavailable')}</p>
      )}
      {metrics.status === 'unavailable' ? (
        <p role="status" className="py-3 text-xs text-muted-foreground">{t('apps.observability.rds.metricsUnavailable', 'RDS metrics are unavailable for this window.')}</p>
      ) : (
        <div className="grid gap-3 @xl:grid-cols-2">
          {metrics.series.map((series) => {
            const label = labels[series.name] ?? series.name
            const last = series.points[series.points.length - 1]
            const format = (value: number) => numbers.format(value)
            return (
              <section key={series.name} className={`${card} p-3`}>
                <h3 className="flex flex-wrap justify-between gap-1 text-xs font-medium">
                  {label}
                  <span className="font-mono text-muted-foreground">{last ? `${format(last.value)} ${series.unit}` : series.unit}</span>
                </h3>
                {last ? (
                  <FcChart label={label} window={observation.window} format={format} showPointMarkers={series.points.length <= 100}
                    series={[{ label, points: asChartSeries(series) }]} />
                ) : <p className="py-3 text-xs text-muted-foreground">{t('apps.observability.noData', 'No data in this time window.')}</p>}
                {series.granularitySeconds !== null && (
                  <p className="text-xs text-muted-foreground">{t('apps.observability.rds.sampling', 'Sampling interval {{seconds}} s', { seconds: series.granularitySeconds })}</p>
                )}
              </section>
            )
          })}
        </div>
      )}
    </div>
  )
}

type RdsRequestState = { key: number } & ({ observation: AppRdsObservability } | { error: 'unavailable' | 'forbidden' | 'error' })

export function AppRdsObservabilityTabContent({ appId }: { appId: string }) {
  const target = usePanelTarget(appId)
  const { t } = useTranslation()
  const [preset, setPreset] = useState('60')
  const [request, setRequest] = useState(() => ({ key: 0, window: recentWindow(60) }))
  const [result, setResult] = useState<RdsRequestState>()
  const [invalid, setInvalid] = useState(false)

  useEffect(() => {
    let current = true
    void getBackend().apps.readAppRdsObservability(target, request.window).then(
      (observation) => { if (current) setResult({ key: request.key, observation }) },
      (error: unknown) => {
        if (!current) return
        const status = (error as { status?: number } | null)?.status
        setResult({ key: request.key, error: status === 401 || status === 403 ? 'forbidden'
          : status === 404 || status === 409 || status === 503 ? 'unavailable' : 'error' })
      },
    )
    return () => { current = false }
  }, [target, request])

  function updateWindow(window: AppRdsWindow) {
    setInvalid(false)
    setRequest((previous) => ({ window, key: previous.key + 1 }))
  }

  const active = result?.key === request.key ? result : undefined
  const observation = active && 'observation' in active ? active.observation : undefined
  const error = active && 'error' in active ? active.error : undefined
  const errorMessage = error === 'forbidden' ? t('apps.observability.forbidden', 'You do not have permission to view this telemetry.')
    : error === 'unavailable' ? t('apps.observability.rds.appUnavailable', 'RDS observability is unavailable for this app.')
      : t('apps.observability.error', 'Could not load telemetry. Refresh to try again.')

  return (
    <div className="@container flex h-full min-h-0 flex-col overflow-auto bg-background text-foreground">
      <header className="shrink-0 space-y-3 border-b border-border-soft p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label={t('apps.observability.window', 'Time window')} className={field} value={preset} onChange={(event) => {
            const value = event.target.value
            setPreset(value)
            if (value !== 'custom') updateWindow(recentWindow(Number(value)))
          }}>
            {WINDOWS.map((minutes) => (
              <option key={minutes} value={minutes}>
                {minutes < 60 ? t('apps.observability.lastMinutes', 'Last {{count}} min', { count: minutes })
                  : t('apps.observability.lastHours', 'Last {{count}} h', { count: minutes / 60 })}
              </option>
            ))}
            <option value="custom">{t('apps.observability.custom', 'Custom window')}</option>
          </select>
          <Button type="button" size="sm" variant="outline" className="h-8 gap-1" onClick={() =>
            updateWindow(preset === 'custom' ? request.window : recentWindow(Number(preset)))}>
            <RotateCcw className="size-3" aria-hidden="true" />{t('common.refresh', 'Refresh')}
          </Button>
        </div>
        {preset === 'custom' && (
          <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
            event.preventDefault()
            const data = new FormData(event.currentTarget)
            const from = Date.parse(String(data.get('from')))
            const to = Date.parse(String(data.get('to')))
            const duration = to - from
            if (!Number.isFinite(duration) || from < 0 || duration < 2 * MINUTE || duration > 360 * MINUTE) {
              setInvalid(true)
              return
            }
            updateWindow({ from: secondsIso(from), to: secondsIso(to) })
          }}>
            <label className="grid gap-1 text-[11px] text-muted-foreground">
              {t('apps.observability.start', 'Start')} <input required name="from" type="datetime-local" className={field} defaultValue={localInput(request.window.from)} />
            </label>
            <label className="grid gap-1 text-[11px] text-muted-foreground">
              {t('apps.observability.end', 'End')} <input required name="to" type="datetime-local" className={field} defaultValue={localInput(request.window.to)} />
            </label>
            <Button type="submit" size="sm" variant="outline" className="h-8">{t('apps.observability.apply', 'Apply')}</Button>
            {invalid && <p role="alert" className="w-full text-xs text-destructive">{t('apps.observability.rds.invalidWindow', 'Enter a window from 2 minutes to 6 hours.')}</p>}
          </form>
        )}
      </header>
      <Tabs.Root defaultValue="metrics" className="min-w-0 p-3.5">
        <Tabs.List aria-label="RDS" className="mb-3 flex flex-wrap gap-1 border-b border-border-soft pb-1.5">
          <FcTab value="metrics">Metrics</FcTab>
          <FcTab value="slow">{t('apps.observability.rds.slowQueries', 'Slow Queries')}</FcTab>
        </Tabs.List>
        {!active && <p role="status" className="py-2 text-xs text-muted-foreground">{t('common.loading', 'Loading…')}</p>}
        {error && <p role="status" className="py-2 text-xs text-muted-foreground">{errorMessage}</p>}
        <Tabs.Content value="metrics">{observation && <RdsMetrics observation={observation} />}</Tabs.Content>
        <Tabs.Content value="slow">{observation && <RdsSlowQueries key={request.key} slow={observation.slow} window={observation.window} />}</Tabs.Content>
      </Tabs.Root>
    </div>
  )
}
