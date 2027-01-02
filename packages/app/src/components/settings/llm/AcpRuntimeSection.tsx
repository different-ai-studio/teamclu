import * as React from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertCircle,
  CheckCircle2,
  KeyRound,
  Loader2,
  RefreshCw,
  Sparkles,
  Terminal,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { AcpRuntimeStatus } from '@/lib/daemon/daemon-acp-runtime'
import { SectionHeader, SettingCard } from '../shared'

interface AcpRuntimeSectionProps {
  status: AcpRuntimeStatus
  refreshing: boolean
  onRefresh: () => void
}

export function AcpRuntimeSection({
  status,
  refreshing,
  onRefresh,
}: AcpRuntimeSectionProps) {
  const { t } = useTranslation()
  const acp = status.acp
  const caps = acp.capabilities

  const capabilityBadges = React.useMemo(() => {
    if (!caps) return []
    const items: string[] = []
    if (caps.loadSession || caps.resumeSession) items.push('Resume')
    if (caps.mcpHttp) items.push('MCP HTTP')
    if (caps.promptImage) items.push('Images')
    if (caps.forkSession) items.push('Fork')
    return items
  }, [caps])

  return (
    <div className="space-y-4">
      <SectionHeader
        icon={Terminal}
        title={t('settings.acp.title', 'ACP 智能体状态')}
        description={t(
          'settings.acp.desc',
          '当前通过标准 Agent Client Protocol 连接外部 CLI，直接使用该 CLI 本机已登录的账号与模型配额',
        )}
      />
      <div className="-mt-3 flex justify-end">
        <Button
          variant="outline"
          size="sm"
          disabled={refreshing}
          onClick={onRefresh}
          className="h-7 gap-1.5 text-[12px]"
        >
          {refreshing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5" />
          )}
          {t('settings.acp.refresh', '刷新状态与模型')}
        </Button>
      </div>

      <SettingCard className="!p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {acp.binaryFound ? (
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
            ) : (
              <AlertCircle className="h-4 w-4 text-destructive" />
            )}
            <span className="text-[13.5px] font-semibold text-foreground">
              {acp.agentName || acp.providerName}
            </span>
            {acp.agentVersion && (
              <span className="font-mono text-[11px] text-faint">v{acp.agentVersion}</span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {acp.tier?.name && (
              <span className="inline-flex items-center gap-1 rounded-md border border-border bg-panel px-2 py-0.5 text-[11.5px] font-medium text-foreground">
                <Sparkles className="h-3 w-3 text-muted-foreground" />
                {acp.tier.name}
              </span>
            )}
            {typeof acp.modelCount === 'number' && acp.modelCount > 0 && (
              <span className="rounded-md bg-panel px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                {acp.modelCount} {t('settings.acp.modelsUnit', 'models')}
              </span>
            )}
          </div>
        </div>

        <div className="space-y-1.5 rounded-lg border border-border/60 bg-background px-3 py-2 text-[12px]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">
              {t('settings.acp.executable', '可执行路径')}
            </span>
            <span className="truncate font-mono text-[11px] text-foreground">
              {acp.resolvedPath ??
                (acp.binaryFound
                  ? acp.command
                  : t('settings.acp.binaryMissing', '未在 PATH 中找到 {{cmd}}', {
                      cmd: acp.command || '(empty)',
                    }))}
            </span>
          </div>

          {capabilityBadges.length > 0 && (
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">
                {t('settings.acp.capabilities', '协议能力')}
              </span>
              <div className="flex flex-wrap justify-end gap-1">
                {capabilityBadges.map((cap) => (
                  <span
                    key={cap}
                    className="rounded border border-border bg-paper px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground"
                  >
                    {cap}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        {acp.error && (
          <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[12px] text-destructive">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="break-all">{acp.error}</span>
          </div>
        )}

        <div className="flex items-start gap-2 rounded-lg bg-panel/60 px-3 py-2 text-[12px] text-muted-foreground">
          <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div className="space-y-1">
            <p>
              {t(
                'settings.acp.authNote',
                '账号与订阅由外部 CLI 自行管理。如果未登录或配额变更，请在终端完成登录后点击右上角刷新。',
              )}
            </p>
            {acp.loginHint && (
              <p className="inline-flex items-center gap-1.5 font-mono text-[11px] text-foreground">
                <Terminal className="h-3 w-3 text-faint" />
                {acp.loginHint}
              </p>
            )}
          </div>
        </div>
      </SettingCard>
    </div>
  )
}
