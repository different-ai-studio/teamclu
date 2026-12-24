import { Tabs } from 'radix-ui'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import type { FcData } from './data'

export const card = 'min-w-0 rounded-lg border border-border bg-paper'
export const field = 'h-8 min-w-0 rounded-md border border-border bg-paper px-2 text-xs text-foreground'

export function FcTab({ value, children }: { value: string; children: React.ReactNode }) {
  return (
    <Tabs.Trigger value={value} className="shrink-0 rounded-md px-2.5 py-1.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=active]:bg-selected data-[state=active]:font-semibold data-[state=active]:text-foreground">
      {children}
    </Tabs.Trigger>
  )
}

export function DataStatus({ data, onMore }: { data: FcData; onMore: () => void }) {
  const { t } = useTranslation()
  const message = {
    loading: t('common.loading', 'Loading…'),
    not_collected: t('apps.observability.notCollected', 'Telemetry collection is not enabled for this app.'),
    forbidden: t('apps.observability.forbidden', 'You do not have permission to view this telemetry.'),
    unavailable: t('apps.observability.unavailable', 'Telemetry is unavailable for this app.'),
    error: t('apps.observability.error', 'Could not load telemetry. Refresh to try again.'),
    ready: '',
  }[data.status]
  return (
    <>
      {message && <p className="py-2 text-xs text-muted-foreground" role="status">{message}</p>}
      {data.partial && (
        <p className="py-2 text-xs text-muted-foreground" role="status">
          {data.cursor
            ? t('apps.observability.partial', 'The scan was truncated. Load more to continue.')
            : t('apps.observability.partialRetry', 'Results are incomplete. Refresh or choose a shorter time window.')}
        </p>
      )}
      {data.status === 'ready' && !data.partial && !data.items.length && !data.cursor && (
        <p className="py-5 text-xs text-muted-foreground" role="status">{t('apps.observability.noData', 'No data in this time window.')}</p>
      )}
      {data.cursor && (
        <Button type="button" variant="outline" size="sm" onClick={onMore}>
          {t('apps.observability.more', 'Load more')}
        </Button>
      )}
    </>
  )
}
