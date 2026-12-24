import { Fragment, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronRight } from 'lucide-react'
import type { AppRdsObservability, AppRdsSlowSample } from '@/lib/backend/types'
import { formatMs, windowClock } from '../fc-observability/data'
import { card, field } from '../fc-observability/shared'

type Slow = AppRdsObservability['slow']
type Group = { key: string; template: string | null; samples: AppRdsSlowSample[]; maxMs: number | null }

function groupSamples(samples: AppRdsSlowSample[]): Group[] {
  const groups = new Map<string, Group>()
  for (const [index, sample] of samples.entries()) {
    const key = sample.templateId ? `id:${sample.templateId}`
      : sample.template ? `template:${sample.template}` : `sample:${index}`
    const group = groups.get(key) ?? { key, template: sample.template, samples: [], maxMs: null }
    group.samples.push(sample)
    group.template ??= sample.template
    if (sample.durationMs !== null) group.maxMs = Math.max(group.maxMs ?? 0, sample.durationMs)
    groups.set(key, group)
  }
  return [...groups.values()]
}

export function RdsSlowQueries({ slow, window }: { slow: Slow; window: AppRdsObservability['window'] }) {
  const { t } = useTranslation()
  const [sort, setSort] = useState('duration')
  const [expanded, setExpanded] = useState<string>()
  const clock = windowClock(window)
  const title = t('apps.observability.rds.slowQueries', 'Slow Queries')
  if (slow.status === 'unavailable') {
    return <p role="status" className="py-3 text-xs text-muted-foreground">{t('apps.observability.rds.slowUnavailable', 'Slow query data is unavailable for this app.')}</p>
  }

  const groups = groupSamples(slow.samples).sort((a, b) => sort === 'samples'
    ? b.samples.length - a.samples.length
    : (b.maxMs ?? -1) - (a.maxMs ?? -1))
  const header = 'px-3 py-2 text-start font-medium text-muted-foreground'
  const value = 'border-t border-border-soft px-3 py-2 font-mono tabular-nums'
  return (
    <div className="min-w-0 space-y-3">
      {slow.status === 'partial' && (
        <p role="status" className="text-xs text-muted-foreground">{t('apps.observability.rds.partial', 'Only part of this window is available.')}</p>
      )}
      {!groups.length ? (
        <p role="status" className="py-2 text-xs text-muted-foreground">{t('apps.observability.rds.noSlowQueries', 'No slow query samples in this window.')}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">{t('apps.observability.rds.sampleScope', 'Samples for this App in the selected window')}</p>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              {t('apps.observability.rds.sort', 'Sort by')}
              <select value={sort} onChange={(event) => setSort(event.target.value)} className={field}>
                <option value="duration">{t('apps.observability.rds.maxDuration', 'Longest sample')}</option>
                <option value="samples">{t('apps.observability.rds.samples', 'Samples')}</option>
              </select>
            </label>
          </div>
          <div className={`${card} overflow-x-auto focus-visible:outline-ring`} tabIndex={0} role="region" aria-label={title}>
            <table className="w-full min-w-[380px] text-xs">
              <caption className="sr-only">{title}</caption>
              <thead className="bg-panel">
                <tr>
                  <th scope="col" className={header}>{t('apps.observability.rds.template', 'SQL template')}</th>
                  <th scope="col" className={header}>{t('apps.observability.rds.samples', 'Samples')}</th>
                  <th scope="col" className={header}>{t('apps.observability.rds.maxDuration', 'Longest sample')}</th>
                </tr>
              </thead>
              <tbody>
                {groups.map((group) => {
                  const isExpanded = expanded === group.key
                  return (
                    <Fragment key={group.key}>
                      <tr>
                        <th scope="row" className="max-w-[360px] border-t border-border-soft px-3 py-2 text-start font-normal">
                          <button type="button" aria-expanded={isExpanded} onClick={() => setExpanded(isExpanded ? undefined : group.key)}
                            className="flex w-full items-center gap-1.5 rounded text-start outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
                            <ChevronRight className={`size-3 shrink-0 ${isExpanded ? 'rotate-90' : ''}`} aria-hidden="true" />
                            <span className="truncate font-mono">{group.template ?? t('apps.observability.rds.templateUnavailable', 'Template unavailable')}</span>
                          </button>
                        </th>
                        <td className={value}>{group.samples.length}</td>
                        <td className={value}>{formatMs(group.maxMs ?? undefined)}</td>
                      </tr>
                      {isExpanded && (
                        <tr>
                          <td colSpan={3} className="space-y-2 border-t border-border-soft bg-background p-3">
                            {group.template && <pre className="whitespace-pre-wrap break-all font-mono">{group.template}</pre>}
                            <ul aria-label={t('apps.observability.rds.samples', 'Samples')} className="divide-y divide-border-soft">
                              {group.samples.map((sample, index) => (
                                <li key={index} className="space-y-1 py-2">
                                  <div className="flex flex-wrap gap-3 font-mono text-muted-foreground">
                                    <time dateTime={sample.at}>{clock(sample.at)}</time>
                                    <span>{formatMs(sample.durationMs ?? undefined)}</span>
                                  </div>
                                  <pre className="whitespace-pre-wrap break-all font-mono">{sample.sql ?? t('apps.observability.rds.sampleUnavailable', 'SQL text unavailable')}</pre>
                                </li>
                              ))}
                            </ul>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  )
}
