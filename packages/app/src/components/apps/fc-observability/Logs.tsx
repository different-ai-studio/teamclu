import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { AppLogsTabContent } from '../AppLogsTabContent'
import type { AppFcInstanceEvent, AppFcInvocation, AppFcQuery } from '@/lib/backend/types'
import { formatMs, windowClock, useFcData, type FcWindow } from './data'
import { card, DataStatus, field } from './shared'
import { cn } from '@/lib/utils'

export type InvocationFilter = 'all' | '5xx' | 'cold'

const th = 'px-2.5 py-2 font-medium text-muted-foreground'
const td = 'border-t border-border-soft px-2.5 py-2'

type LogProps = { appId: string; window: FcWindow; revision: number }

export function InvocationLog({ appId, window, revision, initialFilter, requested, onMetrics, onEvents, onOutput }: LogProps & {
  initialFilter: InvocationFilter
  requested: AppFcInvocation | null
  onMetrics: (request: AppFcInvocation) => void
  onEvents: (instance: string) => void
  onOutput: (request: string) => void
}) {
  const { t } = useTranslation()
  const clock = windowClock(window)
  const [filters, setFilters] = useState<{ search: string; status: string }>({
    search: requested?.requestId ?? '', status: initialFilter,
  })
  const [selected, setSelected] = useState<AppFcInvocation | null>(requested)
  const { status, search } = filters
  const query: AppFcQuery = { ...window, kind: 'invocations' }
  if (search.startsWith('/')) query.path = search.split(/[?#]/, 1)[0]
  else if (search) query.requestId = search
  if (status === 'cold') query.coldStart = true
  else if (/^[1-5]\d\d$/.test(status)) query.statusCode = Number(status)
  const result = useFcData(appId, query, 1, revision)
  const invocations = result.data.items.filter((item): item is AppFcInvocation =>
    item.kind === 'invocations' && (status !== '5xx' || (item.statusCode !== undefined && item.statusCode >= 500)),
  )
  const active = invocations.find((item) => item.requestId === selected?.requestId && item.ts === selected.ts)
  const labels = [
    t('apps.observability.start', 'Start'), t('apps.observability.requestId', 'Request ID'),
    t('apps.observability.path', 'Path'), t('apps.observability.status', 'Status'),
    t('apps.observability.execution', 'Execution'), t('apps.observability.instanceId', 'Instance ID'),
  ]
  return (
    <div className="space-y-3">
      <form className="flex flex-wrap gap-2" onSubmit={(event) => {
        event.preventDefault()
        const form = new FormData(event.currentTarget)
        setFilters({ search: String(form.get('search') ?? '').trim(), status: String(form.get('status') ?? 'all') })
        setSelected(null)
      }}>
        <input name="search" defaultValue={search} maxLength={1024} aria-label={t('apps.observability.findRequest', 'Exact request ID or path')}
          placeholder={t('apps.observability.findRequest', 'Exact request ID or path')} className={cn(field, 'min-w-[136px] flex-1')} />
        <select name="status" defaultValue={status} aria-label={labels[3]} className={field}>
          <option value="all">{t('apps.observability.allRequests', 'All invocations')}</option>
          <option value="5xx">HTTP 5xx</option>
          <option value="cold">{t('apps.observability.coldStarts', 'Cold starts')}</option>
          {[200, 400, 401, 403, 404, 429, 500, 502, 503, 504].map((code) => <option value={code} key={code}>{code}</option>)}
        </select>
        <Button type="submit" variant="outline" size="sm" className="h-8">{t('apps.observability.apply', 'Apply')}</Button>
      </form>
      {invocations.length > 0 && (
        <div className={cn(card, 'overflow-auto')}>
          <table className="w-full whitespace-nowrap text-left text-xs">
            <thead className="bg-panel"><tr>{labels.map((label) => <th key={label} scope="col" className={th}>{label}</th>)}</tr></thead>
            <tbody>{invocations.map((item, index) => (
              <tr key={`${item.requestId}:${item.ts}:${index}`} className={item === active ? 'bg-selected' : undefined}>
                <td className={cn(td, 'font-mono')}>{clock(item.startedAt ?? item.ts)}</td>
                <td className={td}><button type="button" className="font-mono underline-offset-2 hover:underline" onClick={() => setSelected(item)} aria-expanded={item === active}
                  autoFocus={item === active && requested?.requestId === item.requestId && requested.ts === item.ts}>{item.requestId}</button></td>
                <td className={cn(td, 'max-w-[220px] truncate font-mono')} title={item.path}>{item.method} {item.path ?? '—'}</td>
                <td className={cn(td, 'font-mono', (item.statusCode ?? 0) >= 400 && 'text-destructive')}>{item.statusCode ?? '—'}</td>
                <td className={cn(td, 'font-mono')}>{formatMs(item.executionMs)}</td>
                <td className={cn(td, 'font-mono')}>{item.instanceId ?? '—'}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      {status === '5xx' && result.data.items.length > 0 && !invocations.length && (
        <p className="text-xs text-muted-foreground" role="status">{t('apps.observability.no5xx', 'No HTTP 5xx in the loaded records.')}</p>
      )}
      {active && <InvocationDetail request={active} onMetrics={onMetrics} onEvents={onEvents} onOutput={onOutput} />}
      <DataStatus {...result} />
    </div>
  )
}

function InvocationDetail({ request, onMetrics, onEvents, onOutput }: {
  request: AppFcInvocation
  onMetrics: (request: AppFcInvocation) => void
  onEvents: (instance: string) => void
  onOutput: (request: string) => void
}) {
  const { t } = useTranslation()
  const when = (value: string | undefined) => value ? new Date(value).toLocaleString() : '—'
  const instance = request.instanceId
  const fields = [
    [t('apps.observability.start', 'Start'), when(request.startedAt)],
    [request.endEstimated ? t('apps.observability.estimatedEnd', 'End (estimated)') : t('apps.observability.end', 'End'), when(request.endedAt)],
    [t('apps.observability.schedule', 'Scheduling'), formatMs(request.scheduleMs)],
    [t('apps.observability.execution', 'Execution'), formatMs(request.executionMs)],
    [t('apps.observability.instanceId', 'Instance ID'), instance ?? '—'],
    [t('apps.observability.status', 'Status'), request.statusCode ?? '—'],
    [t('apps.observability.coldStart', 'Cold start'), request.coldStart === undefined ? '—' : request.coldStart ? t('apps.observability.yes', 'Yes') : t('apps.observability.no', 'No')],
    [t('apps.observability.coldStartTime', 'Cold start time'), formatMs(request.coldStartMs)],
    [t('apps.observability.errorType', 'Error type'), request.errorType ?? '—'],
  ]
  return (
    <article className={cn(card, 'space-y-3 p-3')}>
      <h3 className="break-all text-[13px] font-semibold">{t('apps.observability.invocationDetail', 'Invocation details')} <code className="font-normal text-muted-foreground">{request.requestId}</code></h3>
      <dl className="grid grid-cols-2 gap-3 text-xs @lg:grid-cols-3">
        {fields.map(([name, value]) => <div key={name}><dt className="text-muted-foreground">{name}</dt><dd className="mt-1 break-all font-mono">{value}</dd></div>)}
      </dl>
      <div className="flex flex-wrap gap-2">
        {instance && <Button type="button" variant="outline" size="sm" onClick={() => onMetrics(request)}>{t('apps.observability.viewMetrics', 'View instance metrics')}</Button>}
        {instance && <Button type="button" variant="outline" size="sm" onClick={() => onEvents(instance)}>{t('apps.observability.viewEvents', 'View instance events')}</Button>}
        <Button type="button" variant="outline" size="sm" onClick={() => onOutput(request.requestId)}>{t('apps.observability.viewOutput', 'View application output')}</Button>
      </div>
    </article>
  )
}

export function InstanceEvents({ appId, window, revision, instanceId }: LogProps & { instanceId: string }) {
  const { t } = useTranslation()
  const clock = windowClock(window)
  const [filters, setFilters] = useState({ instanceId, eventType: '' })
  const query: AppFcQuery = { ...window, kind: 'instance-events', instanceId: filters.instanceId || undefined, eventType: filters.eventType || undefined }
  const result = useFcData(appId, query, 1, revision)
  const rows = result.data.items.filter((item): item is AppFcInstanceEvent => item.kind === 'instance-events')
  const labels = [t('apps.observability.time', 'Time'), t('apps.observability.instanceId', 'Instance ID'), t('apps.observability.eventType', 'Event type'), t('apps.observability.reason', 'Reason')]
  return (
    <div className="space-y-3">
      <form className="flex flex-wrap gap-2" onSubmit={(event) => {
        event.preventDefault()
        const form = new FormData(event.currentTarget)
        setFilters({ instanceId: String(form.get('instanceId') ?? '').trim(), eventType: String(form.get('eventType') ?? '').trim() })
      }}>
        <input name="instanceId" aria-label={labels[1]} placeholder={labels[1]} className={field} defaultValue={instanceId} maxLength={1024} />
        <input name="eventType" aria-label={labels[2]} placeholder={labels[2]} className={field} maxLength={1024} />
        <Button type="submit" size="sm" variant="outline" className="h-8">{t('apps.observability.apply', 'Apply')}</Button>
      </form>
      {rows.length > 0 && (
        <div className={cn(card, 'overflow-auto')}>
          <table className="w-full text-left text-xs">
            <thead className="bg-panel"><tr>{labels.map((label) => <th key={label} scope="col" className={cn(th, 'whitespace-nowrap')}>{label}</th>)}</tr></thead>
            <tbody>{rows.map((row, index) => (
              <tr key={`${row.instanceId}:${row.ts}:${index}`}>
                <td className={cn(td, 'whitespace-nowrap font-mono')} title={row.ts}>{clock(row.ts)}</td>
                <td className={cn(td, 'font-mono')}>{row.instanceId}</td>
                <td className={cn(td, 'font-mono')}>{row.eventType}</td>
                <td className={cn(td, 'min-w-32 break-words')}>{row.reason ?? '—'}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <DataStatus {...result} />
    </div>
  )
}

export function ApplicationOutput({ appId, requestId, since }: { appId: string; requestId?: string; since: number }) {
  const { t } = useTranslation()
  return (
    <div className={cn(card, 'overflow-hidden')}>
      <p className="px-3 pt-2 text-[11px] text-muted-foreground">
        {t('apps.observability.outputWindow', 'Application output uses its own relative time window.')}
      </p>
      <AppLogsTabContent appId={appId} appOutputOnly initialRequestId={requestId} initialSinceMinutes={since} />
    </div>
  )
}
