import { Eye } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import type { AppRow } from '@/lib/backend/types'
import { openAppPreview } from '@/lib/tabs/app-tabs'

export function EnvironmentPreview({ app }: { app: AppRow }) {
  const { t } = useTranslation()
  const ready = app.fcStatus === 'live' && !!(app.publicUrl ?? app.fcEndpoint)
  return <div className="flex flex-wrap items-center gap-2">
    {!ready && <span className="text-[12px] text-muted-foreground">{t('apps.previewAfterRelease')}</span>}
    <Button type="button" size="sm" variant="outline" disabled={!ready}
      data-testid="app-deploy-actions-preview" onClick={() => openAppPreview(app)}>
      <Eye aria-hidden="true" className="size-3.5" />{t('apps.preview', '预览')}
    </Button>
  </div>
}
