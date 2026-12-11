import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Activity, RotateCcw } from 'lucide-react'
import { Tabs } from 'radix-ui'
import { Button } from '@/components/ui/button'
import type { AppFcInvocation } from '@/lib/backend/types'
import { ApplicationOutput, InstanceEvents, InvocationLog, type InvocationFilter } from './fc-observability/Logs'
import { FunctionOverview, InstanceMetrics } from './fc-observability/Metrics'
import { recentWindow, secondsIso, type FcWindow } from './fc-observability/data'
import { FcTab, field } from './fc-observability/shared'

type View = 'metrics' | 'logs'
type Scope = 'overview' | 'instance'
type Log = 'invocations' | 'output' | 'events'
const WINDOWS = [15, 60, 360, 1440, 10080]
const MAX_WINDOW_MS = 14 * 86400_000

function localInput(iso: string) {
  const date = new Date(iso)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

export function AppFcObservabilityTabContent({ appId }: { appId: string }) {
  const { t } = useTranslation()
  const [view, setView] = useState<View>('metrics')
  const [scope, setScope] = useState<Scope>('overview')
  const [log, setLog] = useState<Log>('invocations')
  const [preset, setPreset] = useState('60')
  const [window, setWindow] = useState(() => recentWindow(60))
  const [invalidWindow, setInvalidWindow] = useState(false)
  const [revision, setRevision] = useState(0)
  const [instanceId, setInstanceId] = useState('')
  const [marker, setMarker] = useState<AppFcInvocation | null>(null)
  const [requested, setRequested] = useState<AppFcInvocation | null>(null)
  const [invocationFilter, setInvocationFilter] = useState<InvocationFilter>('all')
  const [eventInstance, setEventInstance] = useState('')
  const [outputRequestId, setOutputRequestId] = useState<string>()
  const [outputSince, setOutputSince] = useState(60)

  function updateWindow(next: FcWindow) {
    setWindow(next)
    setInvalidWindow(false)
    setMarker(null)
    setRequested(null)
  }

  function showInvocations(filter: InvocationFilter, request: AppFcInvocation | null = null) {
    setMarker(null)
    setRequested(request)
    setInvocationFilter(filter)
    setLog('invocations')
    setView('logs')
  }

  function showMetrics(request: AppFcInvocation) {
    setInstanceId(request.instanceId ?? '')
    setMarker(request)
    setView('metrics')
    setScope('instance')
  }

  const props = { appId, window, revision }
  return (
    <div className="@container flex h-full min-h-0 flex-col overflow-auto bg-background text-foreground" data-testid="app-fc-observability">
      <header className="shrink-0 space-y-3 border-b border-border-soft p-3.5">
        <h2 className="flex items-center gap-2 text-[15px] font-semibold">
          <Activity className="size-4" aria-hidden="true" />
          {t('apps.observability.title', 'Observability')}
          <span className="ml-auto font-mono text-xs font-medium text-muted-foreground">FC</span>
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label={t('apps.observability.window', 'Time window')} className={field} value={preset} onChange={(event) => {
            const value = event.target.value
            setPreset(value)
            if (value !== 'custom') updateWindow(recentWindow(Number(value)))
          }}>
            {WINDOWS.map((minutes) => (
              <option key={minutes} value={minutes}>
                {minutes < 60 ? t('apps.observability.lastMinutes', 'Last {{count}} min', { count: minutes })
                  : minutes < 1440 ? t('apps.observability.lastHours', 'Last {{count}} h', { count: minutes / 60 })
                  : t('apps.observability.lastDays', 'Last {{count}} d', { count: minutes / 1440 })}
              </option>
            ))}
            <option value="custom">{t('apps.observability.custom', 'Custom window')}</option>
          </select>
          <Button type="button" size="sm" variant="outline" className="h-8 gap-1" onClick={() => {
            if (preset !== 'custom') updateWindow(recentWindow(Number(preset)))
            setRevision((value) => value + 1)
          }}>
            <RotateCcw className="size-3" aria-hidden="true" />{t('common.refresh', 'Refresh')}
          </Button>
        </div>
        {preset === 'custom' && (
          <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
            event.preventDefault()
            const data = new FormData(event.currentTarget)
            const from = Date.parse(String(data.get('from'))), to = Date.parse(String(data.get('to')))
            if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || from >= to || to - from > MAX_WINDOW_MS) {
              setInvalidWindow(true)
              return
            }
            updateWindow({ from: secondsIso(from), to: secondsIso(to) })
          }}>
            <label className="grid gap-1 text-[11px] text-muted-foreground">
              {t('apps.observability.start', 'Start')} <input required name="from" type="datetime-local" className={field} defaultValue={localInput(window.from)} />
            </label>
            <label className="grid gap-1 text-[11px] text-muted-foreground">
              {t('apps.observability.end', 'End')} <input required name="to" type="datetime-local" className={field} defaultValue={localInput(window.to)} />
            </label>
            <Button type="submit" size="sm" variant="outline" className="h-8">{t('apps.observability.apply', 'Apply')}</Button>
            {invalidWindow && <p role="alert" className="w-full text-xs text-destructive">{t('apps.observability.invalidWindow', 'Enter a time window of up to 14 days.')}</p>}
          </form>
        )}
      </header>
      <Tabs.Root value={view} className="min-w-0 p-3.5" onValueChange={(value) => {
        setMarker(null)
        setView(value as View)
      }}>
        <Tabs.List aria-label="FC" className="mb-3 flex flex-wrap gap-1 border-b border-border-soft pb-1.5">
          <FcTab value="metrics">Metrics</FcTab>
          <FcTab value="logs">Logs</FcTab>
        </Tabs.List>
        <Tabs.Content value="metrics">
          <Tabs.Root value={scope} onValueChange={(value) => { setMarker(null); setScope(value as Scope) }}>
            <Tabs.List aria-label={t('apps.observability.scope', 'Metrics scope')} className="mb-3 inline-flex flex-wrap gap-1 rounded-lg bg-panel p-0.5">
              <FcTab value="overview">{t('apps.observability.overview', 'Function overview')}</FcTab>
              <FcTab value="instance">{t('apps.observability.instanceDetails', 'Instance details')}</FcTab>
            </Tabs.List>
            <Tabs.Content value="overview"><FunctionOverview {...props} onLogs={showInvocations} /></Tabs.Content>
            <Tabs.Content value="instance">
              <InstanceMetrics {...props} instanceId={instanceId} marker={marker}
                onInstance={(id) => { setInstanceId(id); setMarker(null) }}
                onReturn={() => showInvocations('all', marker)} />
            </Tabs.Content>
          </Tabs.Root>
        </Tabs.Content>
        <Tabs.Content value="logs">
          <Tabs.Root value={log} onValueChange={(value) => {
            setLog(value as Log)
            if (value === 'events') setEventInstance('')
            if (value === 'output') { setOutputRequestId(undefined); setOutputSince(preset === 'custom' ? 60 : Number(preset)) }
          }}>
            <Tabs.List aria-label={t('apps.observability.logType', 'Log type')} className="mb-3 inline-flex flex-wrap gap-1 rounded-lg bg-panel p-0.5">
              <FcTab value="invocations">{t('apps.observability.invocations', 'Invocations')}</FcTab>
              <FcTab value="output">{t('apps.logs.kindApp', 'Application output')}</FcTab>
              <FcTab value="events">{t('apps.observability.events', 'Instance events')}</FcTab>
            </Tabs.List>
            <Tabs.Content value="invocations">
              <InvocationLog {...props} key={JSON.stringify([requested?.requestId, invocationFilter, window])}
                initialFilter={invocationFilter} requested={requested}
                onMetrics={showMetrics} onEvents={(id) => { setEventInstance(id); setLog('events') }}
                onOutput={(id) => {
                  setOutputRequestId(id)
                  setOutputSince(Math.max(15, Math.min(10080, Math.ceil((Date.now() - Date.parse(window.from)) / 60_000) + 1)))
                  setLog('output')
                }} />
            </Tabs.Content>
            <Tabs.Content value="output">
              <ApplicationOutput key={JSON.stringify([outputRequestId, outputSince])} appId={appId} requestId={outputRequestId} since={outputSince} />
            </Tabs.Content>
            <Tabs.Content value="events"><InstanceEvents key={eventInstance} {...props} instanceId={eventInstance} /></Tabs.Content>
          </Tabs.Root>
        </Tabs.Content>
      </Tabs.Root>
    </div>
  )
}
