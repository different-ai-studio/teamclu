import { useTranslation } from 'react-i18next'
import { Lock, X } from 'lucide-react'
import { useAgentNotPermittedStore } from '@/stores/agent-not-permitted-store'

/** 「你没有使用 … 的权限」above the composer, after a send was refused for it. */
export function AgentNotPermittedNotice({ sessionId }: { sessionId: string | null | undefined }) {
  const { t } = useTranslation()
  const notice = useAgentNotPermittedStore((s) => (sessionId ? s.bySession[sessionId] : undefined))
  const clear = useAgentNotPermittedStore((s) => s.clear)
  if (!sessionId || !notice) return null
  const agentNames = notice.agentNames.join(t('chat.agentNamesSeparator', { defaultValue: '、' }))
  return (
    <div
      role="status"
      data-testid="agent-not-permitted-notice"
      className="mb-2 flex items-center gap-2 px-1.5 text-[12px] leading-[18px] text-muted-foreground"
    >
      <Lock className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
      <span className="min-w-0 flex-1">
        {t('chat.agentNotPermitted', { defaultValue: '你没有使用 {{agentNames}} 的权限', agentNames })}
      </span>
      <button
        type="button"
        onClick={() => clear(sessionId)}
        aria-label={t('common.dismiss', 'Dismiss')}
        className="shrink-0 rounded p-0.5 text-faint hover:text-foreground"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}
