import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Check, GitBranch } from 'lucide-react'
import { getBackend } from '@/lib/backend'
import type { EnvironmentChoice, EnvironmentPage } from '@/lib/apps/environment-target'
import { EnvironmentUses } from './AppEnvironmentPicker'

interface Props {
  appId: string
  page: EnvironmentPage
  selectedId?: string
  onSelect: (id: string) => void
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
    <td className="px-3 py-4 font-mono text-[12px]">{result?.generation ? '#' + result.generation : '—'}</td>
    <td className="px-3 py-4 text-[12px] text-muted-foreground">{status}</td>
  </>
}

/** Views are selectable even when the caller may not edit the environment.
 * Mutations stay in the verified detail panel, never in a background row. */
export function EnvironmentTable({ appId, page, selectedId, onSelect, busy }: Props) {
  const { t } = useTranslation()
  return <div className="overflow-x-auto rounded-[10px] border border-border-soft" tabIndex={0}
    role="region" aria-label={t('apps.environments.manage')}>
    <table className="w-full min-w-[560px] text-left text-[13px]" aria-label={t('apps.environments.title')}>
      <thead className="bg-panel text-[12px] text-muted-foreground">
        <tr>{[t('apps.environments.name'), t('apps.environments.branch'), t('apps.environments.purpose'),
          t('apps.environments.version'), t('apps.environments.status')].map(label =>
          <th key={label} scope="col" className="px-3 py-2 font-medium">{label}</th>)}</tr>
      </thead>
      <tbody>
        {page.items.map(item => {
          const { appEnvironmentId: id, name, branch } = item
          const active = id === selectedId
          return <tr key={id} className={'border-t border-border-soft ' + (active ? 'bg-selected' : 'hover:bg-panel')}>
            <th scope="row" className={'sticky left-0 max-w-48 px-3 py-4 ' + (active ? 'bg-selected' : 'bg-paper')}>
              <button type="button" aria-current={active || undefined} disabled={busy}
                className="flex items-center gap-1.5 break-all text-left font-semibold text-foreground hover:underline"
                onClick={() => onSelect(id)}>
                {name}{active && <Check aria-hidden="true" className="size-3.5 shrink-0" />}
              </button>
            </th>
            <td className="max-w-44 break-all px-3 py-4">
              {branch ? <span className="flex items-center gap-1.5">
                <GitBranch className="size-3.5 shrink-0" /><code className="text-[12px]">{branch}</code>
              </span> : t('apps.environments.unbound')}
            </td>
            <td className="px-3 py-4"><EnvironmentUses page={page} id={id} /></td>
            <ServingCells appId={appId} item={item} />
          </tr>
        })}
      </tbody>
    </table>
  </div>
}
