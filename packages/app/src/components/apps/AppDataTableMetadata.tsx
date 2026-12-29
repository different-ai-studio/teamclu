import { usePanelTarget } from './use-panel-target'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getBackend } from '@/lib/backend'
import type { AppDataTableDetails } from '@/lib/backend/types'

export function AppDataTableMetadata({ appId, table, view }: {
  appId: string
  table: string
  view: 'structure' | 'indexes'
}) {
  const target = usePanelTarget(appId)
  const { t } = useTranslation()
  const [details, setDetails] = useState<AppDataTableDetails | 'loading' | 'failed'>('loading')

  useEffect(() => {
    let current = true
    void getBackend().apps.getAppDataTableDetails(target, table).then(
      (result) => { if (current) setDetails(result) },
      () => { if (current) setDetails('failed') },
    )
    return () => { current = false }
  }, [target, table])

  if (details === 'loading') {
    return <p className="p-4 text-[12px] text-muted-foreground">{t('common.loading', 'Loading…')}</p>
  }
  if (details === 'failed') {
    return <p role="alert" className="p-4 text-[12px] text-destructive">{t('apps.data.tableDetailsFailed', '无法读取表结构和索引。')}</p>
  }
  if (view === 'indexes' && details.indexes.length === 0) {
    return <p className="p-4 text-[12px] text-muted-foreground">{t('apps.data.noIndexes', '这张表没有索引。')}</p>
  }

  const title = view === 'structure' ? t('apps.data.tableStructure', '表结构') : t('apps.data.tableIndexes', '表索引')
  const headers = view === 'structure'
    ? [t('apps.data.columnName', '列名'), t('apps.data.columnType', '类型'), t('apps.data.columnNullable', '允许 NULL'), t('apps.data.primaryKey', '主键')]
    : [t('apps.data.indexName', '索引名'), t('apps.data.indexDefinition', '定义')]

  return (
    <div role="region" aria-label={title} tabIndex={0} className="min-h-0 flex-1 overflow-auto focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-foreground">
      <table className="w-full text-left text-[12px]">
        <caption className="sr-only">{title}</caption>
        <thead className="sticky top-0 z-10 bg-panel text-foreground">
          <tr>{headers.map((header) => (
            <th key={header} scope="col" className="whitespace-nowrap px-3 py-1.5 font-semibold">{header}</th>
          ))}</tr>
        </thead>
        <tbody className="font-mono text-ink-2">
          {view === 'structure' ? details.table.columns.map((column) => (
            <tr key={column.name} className="border-b border-border-soft">
              <th scope="row" className="whitespace-nowrap px-3 py-1.5 font-medium">{column.name}</th>
              <td className="whitespace-nowrap px-3 py-1.5">{column.dataType}</td>
              <td className="px-3 py-1.5">{column.nullable ? t('apps.data.yes', '是') : t('apps.data.no', '否')}</td>
              <td className="px-3 py-1.5">{details.table.primaryKey.includes(column.name) ? t('apps.data.yes', '是') : t('apps.data.no', '否')}</td>
            </tr>
          )) : details.indexes.map((index) => (
            <tr key={index.name} className="border-b border-border-soft">
              <th scope="row" className="whitespace-nowrap px-3 py-1.5 align-top font-medium">{index.name}</th>
              <td className="px-3 py-1.5 align-top"><code className="whitespace-pre-wrap break-words">{index.definition}</code></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
