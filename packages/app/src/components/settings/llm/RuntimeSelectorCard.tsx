import * as React from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  Loader2,
  RotateCw,
  Terminal,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn, isTauri } from '@/lib/utils'
import {
  FALLBACK_ACP_PRESETS,
  formatArgsInput,
  parseArgsInput,
  restartLocalDaemon,
  saveLocalRuntimeConfig,
  type AcpPresetInfo,
  type AcpRuntimeStatus,
  type LocalRuntimeKind,
} from '@/lib/daemon/daemon-acp-runtime'
import { SectionHeader, SettingCard } from '../shared'

interface RuntimeSelectorCardProps {
  status: AcpRuntimeStatus | null
  loading: boolean
  onApplied: () => Promise<void> | void
}

function sameArgs(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

export function RuntimeSelectorCard({ status, loading, onApplied }: RuntimeSelectorCardProps) {
  const { t } = useTranslation()
  const presets: AcpPresetInfo[] = status?.presets?.length
    ? status.presets
    : FALLBACK_ACP_PRESETS

  const [runtime, setRuntime] = React.useState<LocalRuntimeKind>(
    status?.configuredRuntime ?? status?.activeRuntime ?? 'pi',
  )
  const [provider, setProvider] = React.useState<string>(
    status?.acp?.provider ?? 'antigravity',
  )
  const [customCommand, setCustomCommand] = React.useState<string>('')
  const [customArgsText, setCustomArgsText] = React.useState<string>('')
  const [showAdvanced, setShowAdvanced] = React.useState<boolean>(false)
  const [saving, setSaving] = React.useState<boolean>(false)
  const [error, setError] = React.useState<string | null>(null)

  const selectedPreset = React.useMemo(
    () => presets.find((p) => p.id === provider) ?? presets[0],
    [presets, provider],
  )

  // Sync local draft whenever daemon status reloads.
  React.useEffect(() => {
    if (!status) return
    setRuntime(status.configuredRuntime ?? status.activeRuntime)
    const nextProvider = status.acp.provider || 'antigravity'
    setProvider(nextProvider)
    const preset = presets.find((p) => p.id === nextProvider)
    const cmdIsCustom =
      !!status.acp.command && status.acp.command !== (preset?.defaultCommand ?? '')
    const argsAreCustom = !sameArgs(status.acp.args ?? [], preset?.defaultArgs ?? [])
    setCustomCommand(cmdIsCustom ? status.acp.command : '')
    setCustomArgsText(argsAreCustom ? formatArgsInput(status.acp.args ?? []) : '')
    if (nextProvider === 'custom' || cmdIsCustom || argsAreCustom) {
      setShowAdvanced(true)
    }
  }, [status, presets])

  const effectiveCommand = customCommand.trim() || selectedPreset?.defaultCommand || ''
  const effectiveArgs = customArgsText.trim()
    ? parseArgsInput(customArgsText)
    : (selectedPreset?.defaultArgs ?? [])
  const commandPreview = [effectiveCommand, ...effectiveArgs].filter(Boolean).join(' ')

  const isDirty = React.useMemo(() => {
    if (!status) return false
    if (runtime !== status.activeRuntime) return true
    if (runtime === 'acp') {
      if (provider !== status.acp.provider) return true
      if (effectiveCommand !== (status.acp.command ?? '')) return true
      if (!sameArgs(effectiveArgs, status.acp.args ?? [])) return true
    }
    return false
  }, [status, runtime, provider, effectiveCommand, effectiveArgs])

  const pendingRestartOnly =
    !!status && status.configuredRuntime !== status.activeRuntime && !isDirty

  const handleSelectProvider = (nextId: string) => {
    setProvider(nextId)
    setCustomCommand('')
    setCustomArgsText('')
    setShowAdvanced(nextId === 'custom')
    setError(null)
  }

  const handleApplyAndRestart = async () => {
    if (runtime === 'acp' && !effectiveCommand) {
      setError(
        t('settings.runtime.commandRequired', '请先填写自定义 ACP 可执行命令'),
      )
      return
    }
    setSaving(true)
    setError(null)
    try {
      const cmdOverride =
        customCommand.trim() && customCommand.trim() !== (selectedPreset?.defaultCommand ?? '')
          ? customCommand.trim()
          : null
      const argsOverride =
        customArgsText.trim() &&
        !sameArgs(parseArgsInput(customArgsText), selectedPreset?.defaultArgs ?? [])
          ? parseArgsInput(customArgsText)
          : null

      await saveLocalRuntimeConfig({
        runtime,
        provider,
        command: provider === 'custom' ? effectiveCommand : cmdOverride,
        args: provider === 'custom' ? effectiveArgs : argsOverride,
      })
      await restartLocalDaemon()
      await onApplied()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  if (!isTauri()) return null

  return (
    <div className="mb-6">
      <SectionHeader
        icon={Cpu}
        title={t('settings.runtime.title', '本地运行时')}
        description={t(
          'settings.runtime.desc',
          '选择内置托管的 Pi，或通过标准 ACP 协议接入本机已登录的外部智能体（切换后需重启本地服务）',
        )}
      />

      <SettingCard className="!p-4 space-y-4">
        {/* Level 1: Pi vs ACP */}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2">
            <Cpu className="h-4 w-4 text-muted-foreground" />
            <span className="text-[13px] font-semibold text-foreground">
              {t('settings.runtime.engineLabel', '运行模式')}
            </span>
            {status && (
              <span className="rounded bg-panel px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
                {status.activeRuntime === 'acp'
                  ? `acp · ${status.acp.provider}`
                  : 'pi'}
              </span>
            )}
          </div>

          <div
            role="radiogroup"
            aria-label={t('settings.runtime.engineLabel', '运行模式')}
            className="inline-flex rounded-lg bg-panel p-0.5"
          >
            {(
              [
                { id: 'pi', label: t('settings.runtime.piLabel', 'Pi（默认托管）') },
                { id: 'acp', label: t('settings.runtime.acpLabel', 'ACP（外部智能体）') },
              ] as const
            ).map((opt) => {
              const selected = runtime === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={saving || loading}
                  onClick={() => {
                    setRuntime(opt.id)
                    setError(null)
                  }}
                  className={cn(
                    'rounded-[7px] px-3 py-1.5 text-[12.5px] font-medium transition-colors',
                    selected
                      ? 'bg-paper text-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {opt.label}
                </button>
              )
            })}
          </div>
        </div>

        {/* Level 2: ACP Provider Presets */}
        {runtime === 'acp' && (
          <div className="space-y-3 border-t border-border/60 pt-3">
            <div>
              <p className="mb-2 text-[12px] font-medium text-muted-foreground">
                {t('settings.runtime.acpProviderLabel', '选择 ACP 智能体')}
              </p>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {presets.map((preset) => {
                  const active = provider === preset.id
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      disabled={saving}
                      onClick={() => handleSelectProvider(preset.id)}
                      className={cn(
                        'flex items-start justify-between gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors',
                        active
                          ? 'border-foreground/30 bg-selected text-foreground'
                          : 'border-border bg-paper text-muted-foreground hover:bg-panel/60 hover:text-foreground',
                      )}
                    >
                      <div className="min-w-0">
                        <div className="truncate text-[12.5px] font-semibold">
                          {preset.displayName}
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[10.5px] text-faint">
                          {preset.defaultCommand || t('settings.runtime.customCmdHint', '自定义命令')}
                        </div>
                      </div>
                      {active && <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-foreground" />}
                    </button>
                  )
                })}
              </div>
            </div>

            {/* Command preview + Advanced override */}
            <div className="rounded-lg border border-border/60 bg-background px-3 py-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <Terminal className="h-3.5 w-3.5 shrink-0 text-faint" />
                  <code className="truncate font-mono text-[11px] text-muted-foreground">
                    {commandPreview || t('settings.runtime.noCommand', '（未设置命令）')}
                  </code>
                </div>
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="inline-flex shrink-0 items-center gap-1 text-[11.5px] text-muted-foreground hover:text-foreground"
                >
                  {showAdvanced ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  )}
                  {t('settings.runtime.advanced', '自定义命令')}
                </button>
              </div>

              {showAdvanced && (
                <div className="mt-3 grid gap-2.5 border-t border-border/50 pt-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label className="text-[11.5px] text-muted-foreground">
                      {t('settings.runtime.commandLabel', '可执行文件（留空用预设）')}
                    </label>
                    <Input
                      value={customCommand}
                      onChange={(e) => setCustomCommand(e.target.value)}
                      placeholder={selectedPreset?.defaultCommand || 'e.g. agy'}
                      className="h-8 font-mono text-[12px]"
                      disabled={saving}
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11.5px] text-muted-foreground">
                      {t('settings.runtime.argsLabel', '启动参数（留空用预设）')}
                    </label>
                    <Input
                      value={customArgsText}
                      onChange={(e) => setCustomArgsText(e.target.value)}
                      placeholder={
                        formatArgsInput(selectedPreset?.defaultArgs ?? []) || 'e.g. acp --stdio'
                      }
                      className="h-8 font-mono text-[12px]"
                      disabled={saving}
                    />
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {error && (
          <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[12px] text-destructive">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {(isDirty || pendingRestartOnly) && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
            <p className="text-[12px] text-muted-foreground">
              {pendingRestartOnly
                ? t(
                    'settings.runtime.pendingRestart',
                    '配置文件已指向新运行时，重启本地服务后生效。',
                  )
                : t(
                    'settings.runtime.restartNotice',
                    '切换运行时会自动重启本机 amuxd 服务并刷新模型列表。',
                  )}
            </p>
            <Button
              size="sm"
              disabled={saving}
              onClick={() => void handleApplyAndRestart()}
              className="h-8 gap-1.5 text-[12.5px]"
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RotateCw className="h-3.5 w-3.5" />
              )}
              {saving
                ? t('settings.runtime.restarting', '正在保存并重启…')
                : t('settings.runtime.applyAndRestart', '保存并重启服务')}
            </Button>
          </div>
        )}
      </SettingCard>
    </div>
  )
}
