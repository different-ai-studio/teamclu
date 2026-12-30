import { canManagePanel, panelTarget } from '@/lib/apps/environment-request'
import { AppTabShell } from './AppTabShell'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import { getBackend } from '@/lib/backend'
import { decodeAppDataTarget } from '@/lib/tabs/app-tabs'
import { AppDataBrowser } from './AppDataBrowser'
import type { AppDataTablesResult, AppRow } from '@/lib/backend/types'

interface AppDataTabContentProps {
  target: string
}

export function AppDataTabContent({ target }: AppDataTabContentProps) {
  const { t } = useTranslation()
  const decoded = decodeAppDataTarget(target)
  if (!decoded) {
    return (
      <p className="p-6 text-[13px] text-muted-foreground">
        {t('apps.data.invalidTarget', '无效的数据表地址')}
      </p>
    )
  }
  return <AppTabShell appId={decoded.appId} title={t('apps.data.title', '线上数据')} environmentAware fullHeight>
    {app => <AppDataForApp app={app} initialTable={decoded.table} />}
  </AppTabShell>
}

function AppDataForApp({ app, initialTable }: { app: AppRow; initialTable: string | null }) {
  const { t } = useTranslation()
  const [data, setData] = useState<{ listed: AppDataTablesResult | null; canEdit: boolean } | null>(null)

  useEffect(() => {
    let current = true
    const { apps } = getBackend()
    void Promise.all([canManagePanel(apps, app), apps.listAppDataTables(panelTarget(app))]).then(
      ([canEdit, listed]) => { if (current) setData({ listed, canEdit }) },
      () => { if (current) setData({ listed: null, canEdit: false }) },
    )
    return () => { current = false }
  }, [app])

  if (data === null) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-[13px] text-muted-foreground">
        <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden="true" />
        {t('common.loading', 'Loading…')}
      </div>
    )
  }

  const { listed, canEdit } = data
  if (listed?.status === 'ok') {
    return <AppDataBrowser app={app} tables={listed.tables} canEdit={canEdit} initialTable={initialTable} />
  }

  return (
    <p className="p-6 text-[13px] text-muted-foreground" data-testid="app-data-tab-reason">
      {listed?.status === 'no_database'
        ? t('apps.data.noDatabase', '这个类型的应用没有数据库。')
        : listed?.status === 'not_deployed'
          ? t('apps.data.notDeployed', '首次部署后就能在这里查看线上数据。')
          : listed?.status === 'unavailable'
            ? t('apps.data.unavailable', '暂时无法访问这个应用的数据库：{{reason}}', { reason: listed.reason })
            : t('apps.data.loadFailed', '读取数据失败')}
    </p>
  )
}
