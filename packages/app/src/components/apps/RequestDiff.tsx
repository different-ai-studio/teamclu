import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import type { EnvironmentRequest } from '@/lib/backend/types'
import { openExternalUrl } from '@/lib/utils'

function forgeUrl(value?: string) {
  if (!value) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}

/** Let the forge enforce repository access. Do not fetch or preview private source here. */
export function RequestDiff({ links, first }: { links?: EnvironmentRequest['reviewLinks']; first: boolean }) {
  const { t } = useTranslation()
  const live = forgeUrl(links?.live)
  const pull = forgeUrl(links?.pull)
  return <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted-foreground">
    {live ? <Button variant="outline" size="sm" onClick={() => void openExternalUrl(live)}>
      {t('apps.requests.liveDiff')}
    </Button> : t(first ? 'apps.requests.first' : 'apps.requests.unknown')}
    {pull && <Button variant="outline" size="sm" onClick={() => void openExternalUrl(pull)}>
      {t('apps.requests.prDiff')}
    </Button>}
  </div>
}
