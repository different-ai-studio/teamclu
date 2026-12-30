import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Check, GitBranch, Pencil } from 'lucide-react'
import { getBackend } from '@/lib/backend'
import type { EnvironmentChoice, EnvironmentPage } from '@/lib/apps/environment-target'
import { AppStatusDot } from './AppStatusDot'
import { EnvironmentUses } from './AppEnvironmentPicker'

interface Props {
  appId: string
  page: EnvironmentPage
  releaseTicks?: Record<string, number>
  selectedId?: string
  onSelect: (id: string) => void
  onEdit?: (id: string) => void
  busy: boolean
}

function ServingCells({ appId, item }: { appId: string; item: EnvironmentChoice }) {
  const { t } = useTranslation()
  const { appEnvironmentId, branch, bindingRevision } = item
  const [result, setResult] = React.useState<{ generation?: string; pending: boolean } | null>()
  React.useEffect(() => {
    let cancelled = false
    async function read() {
      const page = await getBackend().apps.listEnvironmentDeployments({ appId, appEnvironmentId })
      const live = page.servingAttempt
      if (page.appId !== appId || page.appEnvironmentId !== appEnvironmentId ||
          page.bindingRevision !== bindingRevision || page.branch !== branch ||
          (live && (live.appEnvironmentId !== appEnvironmentId || !live.serving || live.status !== 'succeeded'))) {
        throw new Error('Stale environment history')
      }
      const pending = page.items.some(row => row.status === 'running' || row.status === 'pending')
      if (!cancelled) setResult({ generation: live?.generation, pending })
    }
    void read().catch(() => { if (!cancelled) setResult(null) })
    return () => { cancelled = true }
  }, [appId, appEnvironmentId, bindingRevision, branch])
  const status = result === undefined ? t('apps.environmentPicker.loading')
    : result === null ? t('apps.environments.unknown')
    : result.pending ? t('apps.deploying')
    : result.generation ? t('apps.environments.serving') : t('apps.deploymentHistory.none')
  return <>
    <td role="cell" className="col-start-2 row-start-1 px-3 py-1 font-mono text-[12px] @min-[560px]/env:py-4">{result?.generation ? '#' + result.generation : '—'}</td>
    <td role="cell" className="col-start-3 row-start-2 px-3 py-1 text-right text-[12px] text-muted-foreground @min-[560px]/env:py-4 @min-[560px]/env:text-left">
      <span className="inline-flex items-center gap-1.5">
        {result?.generation && !result.pending && <AppStatusDot tone="live" className="shrink-0" />}
        {status}
      </span>
    </td>
  </>
}

/** Views are selectable even when the caller may not edit the environment.
 * Mutations stay in the verified detail panel, never in a background row. */
export function EnvironmentTable({ releaseTicks, appId, page, selectedId, onSelect, onEdit, busy }: Props) {
  const { t } = useTranslation()
  return <div className="@container/env overflow-hidden rounded-[12px] border border-border-soft bg-paper"
    role="region" aria-label={t('apps.environments.manage')}>
    <table role="table" className="block w-full @min-[560px]/env:table text-left text-[13px]" aria-label={t('apps.environments.title')}>
      <thead role="rowgroup" className="@max-[560px]/env:sr-only bg-panel text-[12px] text-muted-foreground">
        <tr role="row">{[t('apps.environments.name'), t('apps.environments.branch'), t('apps.environments.purpose'),
          t('apps.environments.version'), t('apps.environments.status')].map(label =>
          <th role="columnheader" key={label} scope="col" className="px-3 py-2 font-medium">{label}</th>)}
          {onEdit && <th role="columnheader" scope="col" className="w-10"><span className="sr-only">{t('apps.environments.actions')}</span></th>}
        </tr>
      </thead>
      <tbody role="rowgroup" className="block @min-[560px]/env:table-row-group">
        {page.items.map(item => {
          const { appEnvironmentId: id, name, branch } = item
          const active = id === selectedId
          return <tr key={id} role="row" className={'grid grid-cols-[minmax(0,1fr)_auto_auto] items-center border-t border-border-soft @max-[560px]/env:py-2 @min-[560px]/env:table-row ' + (active ? 'bg-selected' : 'hover:bg-panel')}>
            <th role="rowheader" scope="row" className={'min-w-0 break-all px-3 py-1 @min-[560px]/env:max-w-36 @min-[560px]/env:py-4 ' + (active ? 'border-l-2 border-l-foreground' : '')}>
              <button type="button" aria-current={active || undefined} disabled={busy}
                className="flex items-center gap-1.5 break-all text-left font-semibold text-foreground hover:underline"
                onClick={() => onSelect(id)}>
                {name}{active && <Check aria-hidden="true" className="size-3.5 shrink-0" />}
              </button>
            </th>
            <td role="cell" className="col-span-2 col-start-1 row-start-2 break-all px-3 py-1 @min-[560px]/env:max-w-44 @min-[560px]/env:py-4">
              {branch ? <span className="flex items-center gap-1.5">
                <GitBranch className="size-3.5 shrink-0" /><code className="text-[12px]">{branch}</code>
              </span> : t('apps.environments.unbound')}
            </td>
            <td role="cell" className="col-span-3 col-start-1 row-start-3 px-3 py-1 @min-[560px]/env:py-4"><EnvironmentUses page={page} id={id} /></td>
            <ServingCells key={releaseTicks?.[item.appEnvironmentId] ?? 0} appId={appId} item={item} />
            {onEdit && <td role="cell" className="col-start-3 row-start-1 pr-2">
              <button type="button" className="ml-auto flex size-8 items-center justify-center rounded-[7px] text-muted-foreground hover:bg-panel hover:text-foreground disabled:opacity-50"
                aria-label={t('apps.environments.edit') + ' · ' + name} disabled={busy}
                onClick={() => onEdit(id)}>
                <Pencil className="size-3.5" aria-hidden="true" />
              </button>
            </td>}
          </tr>
        })}
      </tbody>
    </table>
  </div>
}
