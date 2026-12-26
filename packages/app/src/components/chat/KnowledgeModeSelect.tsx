import * as React from 'react'
import { BookOpen, Check, ChevronDown } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { isSoloBuild } from '@/lib/config/solo-build'
import { cn } from '@/lib/utils'
import { PromptInputButton } from '@/packages/ai/prompt-input-ui'
import {
  useSessionKnowledgeModeStore,
  type SessionKnowledgeMode,
} from '@/stores/session-knowledge-mode'

/** 知识库 · 自动 / 关闭 for the open session. */
export function KnowledgeModeSelect({
  sessionId,
  iconOnly = false,
}: {
  sessionId: string | null
  /** Icon-only trigger for narrow composers (thread panel). */
  iconOnly?: boolean
}) {
  const { t } = useTranslation()
  const mode = useSessionKnowledgeModeStore((s) =>
    sessionId ? s.bySession[sessionId] : undefined,
  )
  const load = useSessionKnowledgeModeStore((s) => s.load)
  const setMode = useSessionKnowledgeModeStore((s) => s.setMode)

  const refresh = React.useCallback(() => {
    if (!sessionId || isSoloBuild()) return
    load(sessionId).catch((error) => {
      console.warn('[KnowledgeModeSelect] load failed:', error)
    })
  }, [sessionId, load])
  React.useEffect(refresh, [refresh])

  // Unknown (offline, or a server without the setting) shows nothing rather
  // than a guess.
  if (isSoloBuild() || !sessionId || !mode) return null

  const options: Array<{ value: SessionKnowledgeMode; label: string; hint: string }> = [
    {
      value: 'auto',
      label: t('chat.knowledgeMode.auto', '自动'),
      hint: t('chat.knowledgeMode.autoHint', '需要时查团队知识'),
    },
    {
      value: 'off',
      label: t('chat.knowledgeMode.off', '关闭'),
      hint: t('chat.knowledgeMode.offHint', '不查，除非消息里写了 @知识库'),
    },
  ]
  const label = `${t('chat.knowledgeMode.title', '知识库')} · ${
    mode === 'off' ? options[1].label : options[0].label
  }`

  const select = (next: SessionKnowledgeMode) => {
    setMode(sessionId, next).catch((error: unknown) => {
      toast.error(t('chat.knowledgeMode.saveFailed', '没有保存，知识库设置未改变'), {
        description: error instanceof Error ? error.message : String(error),
      })
    })
  }

  return (
    // Anyone in the session can switch it, so opening the menu asks again.
    <DropdownMenu onOpenChange={(open) => open && refresh()}>
      <DropdownMenuTrigger asChild>
        <PromptInputButton
          type="button"
          className={cn(
            'h-8 shrink-0 text-muted-foreground',
            iconOnly ? 'w-8 px-0' : 'gap-1 px-2 text-[12px]',
            mode === 'off' && 'text-faint',
          )}
          data-testid="knowledge-mode-trigger"
          title={label}
          aria-label={label}
        >
          <BookOpen className="h-3.5 w-3.5 shrink-0" aria-hidden />
          {!iconOnly ? (
            <>
              <span className="max-w-[7rem] truncate">{label}</span>
              <ChevronDown className="h-3 w-3 opacity-60" aria-hidden />
            </>
          ) : null}
        </PromptInputButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[16rem]">
        {options.map((option) => (
          <DropdownMenuItem
            key={option.value}
            className="flex items-start gap-2 text-[13px]"
            data-testid={`knowledge-mode-${option.value}`}
            onSelect={() => select(option.value)}
          >
            <span className="min-w-0 flex-1">
              <span className="block">{option.label}</span>
              <span className="block text-[11.5px] text-faint">{option.hint}</span>
            </span>
            {mode === option.value ? <Check className="mt-0.5 h-3.5 w-3.5" aria-hidden /> : null}
          </DropdownMenuItem>
        ))}
        <div className="px-2 py-1 text-[11.5px] text-faint">
          {t('chat.knowledgeMode.shared', '对这个会话里的所有人生效')}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
