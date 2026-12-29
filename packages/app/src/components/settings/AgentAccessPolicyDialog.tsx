import { useTranslation } from 'react-i18next'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { AgentAccessPolicyPanel } from './AgentAccessPolicyPanel'

/** The 「谁可以使用」 panel for any agent, opened from its row's 「权限」 entry. */
export function AgentAccessPolicyDialog({
  agentId,
  agentName,
  teamId,
  open,
  onOpenChange,
}: {
  agentId: string
  agentName: string
  teamId: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="truncate text-[15px]">{agentName}</DialogTitle>
          <DialogDescription className="sr-only">
            {t('settings.agentAccess.title', '谁可以使用')}
          </DialogDescription>
        </DialogHeader>
        {open && (
          <AgentAccessPolicyPanel agentId={agentId} teamId={teamId} onSaved={() => onOpenChange(false)} />
        )}
      </DialogContent>
    </Dialog>
  )
}
