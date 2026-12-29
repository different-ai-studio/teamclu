import { AppTabShell } from './AppTabShell'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Activity } from 'lucide-react'
import { Tabs } from 'radix-ui'
import { AppFcObservabilityTabContent } from './AppFcObservabilityTabContent'
import { AppRdsObservabilityTabContent } from './AppRdsObservabilityTabContent'
import { FcTab } from './fc-observability/shared'

const panel = 'min-h-0 flex-1 outline-none data-[state=inactive]:hidden'

export function AppObservabilityTabContent({ appId }: { appId: string }) {
  const { t } = useTranslation()
  return <AppTabShell appId={appId} title={t('apps.observability.title', 'Observability')} environmentAware fullHeight>
    {() => <Observability appId={appId} />}
  </AppTabShell>
}

function Observability({ appId }: { appId: string }) {
  const { t } = useTranslation()
  const [openedRds, setOpenedRds] = useState(false)

  return (
    <Tabs.Root defaultValue="fc" activationMode="manual"
      onValueChange={(value) => { if (value === 'rds') setOpenedRds(true) }}
      className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-soft px-3.5 py-3">
        <h2 className="flex items-center gap-2 text-[15px] font-semibold">
          <Activity className="size-4" aria-hidden="true" />
          {t('apps.observability.title', 'Observability')}
        </h2>
        <Tabs.List aria-label={t('apps.observability.resource', 'Resource')} className="inline-flex gap-1 rounded-lg bg-panel p-0.5">
          <FcTab value="fc">FC</FcTab>
          <FcTab value="rds">RDS</FcTab>
        </Tabs.List>
      </header>
      <Tabs.Content value="fc" forceMount className={panel}>
        <AppFcObservabilityTabContent key={appId} appId={appId} />
      </Tabs.Content>
      <Tabs.Content value="rds" forceMount className={panel}>
        {openedRds && <AppRdsObservabilityTabContent key={appId} appId={appId} />}
      </Tabs.Content>
    </Tabs.Root>
  )
}
