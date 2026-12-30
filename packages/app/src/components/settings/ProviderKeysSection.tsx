import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { KeyRound, Loader2, Lock, RefreshCw, RotateCcw } from 'lucide-react'
import { getBackend } from '@/lib/backend'
import { CloudApiError } from '@/lib/backend/cloud-api/http'
import { usePlatformOperator } from '@/lib/admin/platform-operator'
import { cn } from '@/lib/utils'
import type {
  ProviderPool,
  ProviderPoolCooldown,
  ProviderPoolKey,
  ProviderPoolUsageWindow,
} from '@/lib/backend/types'
import { SectionHeader, SettingCard } from './shared'
import { OperatorOnly } from './operator-shared'

/**
 * The AI gateway's upstream provider keys — operators only.
 *
 * A provider can hold several keys. When one runs out of balance or quota the
 * gateway benches it and serves from the next, so a dead key never surfaces as
 * a failed request: this screen is where it surfaces instead, and where a key
 * is put back into service after the account behind it is funded.
 *
 * Counters and cooldowns live in the gateway process's memory and start empty
 * when it restarts — they are a live view, not history.
 */

/** A cooldown that is still holding the key back, rather than an expired record. */
const activeCooldowns = (key: ProviderPoolKey) => key.cooldowns.filter((c) => c.active)

const hasActive = (pool: ProviderPool) => pool.keys.some((k) => activeCooldowns(k).length > 0)

/**
 * Status dot colors follow the tool-call card (AGENTS.md §3): green serving,
 * amber for something that clears by itself, destructive for what needs a
 * person. Coral is reserved for the brand accent and stays out of this screen.
 */
/**
 * Fallback wording for the bench reason. The locale files carry the real
 * strings; these keep the row readable when a translation is missing, which is
 * what shipping the raw `exhausted` / `rate_limited` would not do.
 */
const CLASS_LABEL: Record<ProviderPoolCooldown['class'], string> = {
  exhausted: 'out of balance or quota',
  rate_limited: 'throttled',
  invalid: 'key rejected',
}

const DOT: Record<ProviderPoolCooldown['class'] | 'serving' | 'draining', string> = {
  serving: '#2eb872',
  draining: '#e8b54a',
  rate_limited: '#e8b54a',
  exhausted: 'var(--destructive)',
  invalid: 'var(--destructive)',
}

function fmtDuration(iso: string | null, now: number): string | null {
  if (!iso) return null
  const ms = new Date(iso).getTime() - now
  if (!Number.isFinite(ms)) return null
  if (ms <= 0) return '0s'
  const totalSec = Math.ceil(ms / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const totalMin = Math.floor(totalSec / 60)
  if (totalMin < 60) return `${totalMin}m`
  const totalHours = Math.floor(totalMin / 60)
  const remMin = totalMin % 60
  if (totalHours < 24) return remMin > 0 ? `${totalHours}h${remMin}m` : `${totalHours}h`
  const days = Math.floor(totalHours / 24)
  const remHours = totalHours % 24
  return remHours > 0 ? `${days}d${remHours}h` : `${days}d`
}

interface TierOverviewRow {
  tierId: string
  tierName: string
  kind: 'chat' | 'image'
  routing: 'priority' | 'weighted' | 'failover'
  steps: Array<{
    position: number
    providerId: string
    backendId: string
    upstreamModel: string
    weight?: number
  }>
}

function deriveTierOverview(pools: ProviderPool[] | null): TierOverviewRow[] {
  if (!pools?.length) return []
  const byTier = new Map<string, TierOverviewRow>()
  for (const pool of pools) {
    for (const backend of pool.backends ?? []) {
      for (const route of backend.routes) {
        const key = `${route.kind}:${route.tierId}`
        let row = byTier.get(key)
        if (!row) {
          row = {
            tierId: route.tierId,
            tierName: route.tierName,
            kind: route.kind,
            routing: route.routing,
            steps: [],
          }
          byTier.set(key, row)
        }
        row.steps.push({
          position: route.position,
          providerId: pool.providerId,
          backendId: backend.backendId,
          upstreamModel: backend.upstreamModel,
          weight: route.weight,
        })
      }
    }
  }
  const tierOrder = new Map([
    ['chat:default', 0],
    ['chat:pro', 1],
    ['chat:max', 2],
  ])
  return [...byTier.entries()]
    .sort(([ka], [kb]) => (tierOrder.get(ka) ?? 99) - (tierOrder.get(kb) ?? 99) || ka.localeCompare(kb))
    .map(([, row]) => ({
      ...row,
      steps: row.steps.sort((a, b) => a.position - b.position),
    }))
}

function UsageWindowBar({
  label,
  window: win,
  softLimit,
  now,
}: {
  label: string
  window: ProviderPoolUsageWindow
  softLimit: number
  now: number
}) {
  const { t } = useTranslation()
  const barColor =
    win.percent >= 100
      ? 'var(--destructive)'
      : win.percent >= softLimit
        ? '#e8b54a'
        : '#2eb872'
  const resetIn = fmtDuration(win.resetsAt, now)
  return (
    <div className="min-w-[130px] flex-1">
      <div className="mb-1 flex items-baseline justify-between gap-2 text-[10.5px]">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-mono text-foreground tabular-nums">{win.percent}%</span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-panel">
        <div
          className="h-full rounded-full transition-all"
          style={{ width: `${Math.max(0, Math.min(100, win.percent))}%`, background: barColor }}
        />
      </div>
      {resetIn && (
        <p className="mt-0.5 font-mono text-[10px] text-faint tabular-nums">
          {t('settings.providerKeys.resetsIn', 'resets in {{left}}', { left: resetIn })}
        </p>
      )}
    </div>
  )
}

function fmtClock(iso: string | null): string {
  if (!iso) return '—'
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return '—'
  return at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

/**
 * The readable part of an upstream error body.
 *
 * Providers answer with JSON, and the gateway records the first 300 characters
 * of it verbatim. Printed raw that is mostly punctuation — the useful half is
 * the message, or the error type when there is no message.
 */
function fmtUpstreamError(raw: string): string {
  const text = raw.trim()
  if (!text.startsWith('{')) return text.slice(0, 120)
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown; type?: unknown; code?: unknown }; message?: unknown }
    const pick = [body.error?.message, body.error?.type, body.error?.code, body.message].find(
      (v) => typeof v === 'string' && v,
    )
    return String(pick ?? text).slice(0, 120)
  } catch {
    return text.slice(0, 120)
  }
}

/** Whole minutes, then seconds — a cooldown is minutes long, not hours. */
function fmtLeft(iso: string, now: number): string {
  const ms = new Date(iso).getTime() - now
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  const total = Math.ceil(ms / 1000)
  return total >= 60 ? `${Math.floor(total / 60)}m${String(total % 60).padStart(2, '0')}s` : `${total}s`
}

export function ProviderKeysSection() {
  const { t } = useTranslation()
  const { loading: whoamiLoading, operator, userId } = usePlatformOperator()

  const [pools, setPools] = useState<ProviderPool[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [gatewayMissing, setGatewayMissing] = useState(false)
  const [resetting, setResetting] = useState<string | null>(null)
  /** Snapshots are read against this, so the countdowns match the fetch. */
  const [fetchedAt, setFetchedAt] = useState<number | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    setGatewayMissing(false)
    try {
      setPools(await getBackend().admin.getProviderPools())
      setFetchedAt(Date.now())
    } catch (e) {
      // A deployment with no AI gateway is a state to explain, not a failure to
      // report: nothing is broken, the feature is simply not configured here.
      if (e instanceof CloudApiError && e.code === 'ai_gateway_unavailable') {
        setGatewayMissing(true)
      } else {
        setError(e instanceof Error ? e.message : String(e))
      }
      setPools(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (operator) void load()
  }, [operator, load])

  const reset = useCallback(
    async (providerId: string, keyId?: string) => {
      setResetting(keyId ?? providerId)
      setError(null)
      try {
        await getBackend().admin.resetProviderPool(providerId, keyId)
        await load()
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      } finally {
        setResetting(null)
      }
    },
    [load],
  )

  const tierOverview = useMemo(() => deriveTierOverview(pools), [pools])

  const header = (
    <SectionHeader
      icon={KeyRound}
      title={t('settings.providerKeys.title', 'AI 供应商 Key')}
      description={t(
        'settings.providerKeys.description',
        'Upstream keys of this deployment’s AI gateway. A key that runs out of balance or quota is benched and the next one serves, so this is where a dead key shows up. Live state from one gateway process: it starts empty when the gateway restarts.',
      )}
    />
  )

  if (whoamiLoading || !operator) {
    // Same as the other operator screens: a courtesy, since every endpoint
    // behind them checks the caller again on the server.
    return <OperatorOnly header={header} loading={whoamiLoading} userId={userId} />
  }

  return (
    <div className="space-y-6">
      <div className="mb-2 flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">{header}</div>
        <div className="mt-1 flex shrink-0 items-center gap-2">
          {fetchedAt !== null && (
            <span className="font-mono text-[11px] text-faint tabular-nums">{fmtClock(new Date(fetchedAt).toISOString())}</span>
          )}
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            aria-label={t('settings.providerKeys.refresh', 'Refresh')}
            className="inline-flex items-center gap-1.5 rounded-[7px] border border-border bg-paper px-2.5 py-1.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-selected hover:text-foreground disabled:opacity-40"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
            {t('settings.providerKeys.refresh', 'Refresh')}
          </button>
        </div>
      </div>

      {error && (
        <SettingCard>
          <p className="text-[12.5px] text-destructive" role="alert">
            {error}
          </p>
        </SettingCard>
      )}

      {gatewayMissing && (
        <SettingCard data-testid="provider-keys-no-gateway">
          <p className="text-[12.5px] text-ink-2">
            {t(
              'settings.providerKeys.noGateway',
              'This deployment has no AI gateway configured, so it holds no provider keys.',
            )}
          </p>
        </SettingCard>
      )}

      {pools?.length === 0 && !gatewayMissing && (
        <SettingCard>
          <p className="text-[12.5px] text-muted-foreground">
            {t('settings.providerKeys.empty', 'The gateway catalog lists no providers.')}
          </p>
        </SettingCard>
      )}

      {!!pools?.length && (
        <div
          className="flex items-center gap-2 rounded-[10px] border border-border-soft bg-panel/60 px-3 py-2 text-[11.5px] text-muted-foreground"
          data-testid="provider-keys-readonly-banner"
        >
          <Lock className="h-3.5 w-3.5 shrink-0 text-faint" />
          <span>
            {t(
              'settings.providerKeys.readOnlyNotice',
              'Read-only view from catalog.yaml. Edit the deployment catalog file and reload the gateway to change providers, keys, or routes.',
            )}
          </span>
        </div>
      )}

      {!!pools?.length && (
        <SettingCard className="p-4" data-testid="provider-tiers-overview">
          <div className="mb-2.5 flex items-baseline justify-between gap-2">
            <h3 className="text-[12.5px] font-semibold text-foreground">
              {t('settings.providerKeys.routesTitle', 'Tier routing (catalog.yaml)')}
            </h3>
            {tierOverview.length > 0 && (
              <span className="font-mono text-[10.5px] text-faint">
                {t('settings.providerKeys.tierCount', '{{n}} tiers', { n: tierOverview.length })}
              </span>
            )}
          </div>
          {tierOverview.length > 0 ? (
            <div className="divide-y divide-border-soft">
              {tierOverview.map((tier) => (
                <div
                  key={`${tier.kind}:${tier.tierId}`}
                  className="flex flex-wrap items-center justify-between gap-2 py-2 text-[12px]"
                  data-testid={`provider-tier-${tier.tierId}`}
                >
                  <div className="flex items-center gap-2">
                    <span className="font-mono font-semibold text-foreground">{tier.tierId}</span>
                    {tier.tierName && tier.tierName !== tier.tierId && (
                      <span className="text-[11.5px] text-muted-foreground">{tier.tierName}</span>
                    )}
                    <span className="rounded border border-border-soft bg-panel px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                      {tier.routing}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-ink-2">
                    {tier.steps.map((step, idx) => (
                      <span key={`${step.backendId}-${idx}`} className="inline-flex items-center gap-1">
                        {idx > 0 && <span className="text-faint">→</span>}
                        <span className="rounded border border-border-soft bg-background px-1.5 py-0.5">
                          {step.providerId}/{step.upstreamModel}
                          {tier.routing === 'weighted' && step.weight !== undefined ? ` (${step.weight})` : ''}
                        </span>
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-[12px] text-muted-foreground" data-testid="provider-tiers-unavailable">
              {t(
                'settings.providerKeys.routesUnavailable',
                'The connected AI gateway does not yet report tier routing metadata. Deploy the updated ai-gateway to display default / pro / max provider mappings and failover chains.',
              )}
            </p>
          )}
        </SettingCard>
      )}

      {pools?.map((pool) => {
        const softLimit = pool.usageProbe?.softLimitPercent ?? 90
        return (
          <SettingCard key={pool.providerId} className="p-4" data-testid={`provider-pool-${pool.providerId}`}>
            <div className="mb-3 flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="font-mono text-[13px] font-semibold text-foreground">{pool.providerId}</span>
                  <span className="text-[11.5px] text-faint">
                    {t('settings.providerKeys.keyCount', '{{n}} keys', { n: pool.keys.length })}
                  </span>
                  {pool.usageMode && (
                    <span className="rounded border border-border-soft bg-panel px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                      {pool.usageMode}
                    </span>
                  )}
                  {pool.usageProbe && (
                    <span
                      className="rounded border border-border-soft bg-panel px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                      data-testid={`provider-probe-badge-${pool.providerId}`}
                    >
                      {t('settings.providerKeys.usageProbeBadge', 'quota probe · drain ≥{{pct}}%', {
                        pct: pool.usageProbe.softLimitPercent,
                      })}
                    </span>
                  )}
                </div>
                {(pool.apiBase || pool.apiKeyEnv) && (
                  <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
                    {pool.apiBase}
                    {pool.apiBase && pool.apiKeyEnv ? ' · ' : ''}
                    {pool.apiKeyEnv ? `env: ${pool.apiKeyEnv}` : ''}
                  </p>
                )}
                {!!pool.backends?.length && (
                  <div
                    className="mt-2 flex flex-wrap items-center gap-1.5"
                    data-testid={`provider-backends-${pool.providerId}`}
                  >
                    {pool.backends.flatMap((b) =>
                      b.routes.length > 0
                        ? b.routes.map((r) => (
                            <span
                              key={`${b.backendId}-${r.kind}-${r.tierId}-${r.position}`}
                              className="inline-flex items-center gap-1 rounded border border-border-soft bg-background px-1.5 py-0.5 font-mono text-[10.5px] text-ink-2"
                            >
                              <span className="font-semibold text-foreground">{r.tierId}</span>
                              {r.position > 0 && (
                                <span className="text-[9.5px] text-faint">
                                  {t('settings.providerKeys.backupRoute', 'backup #{{n}}', { n: r.position + 1 })}
                                </span>
                              )}
                              <span className="text-faint">·</span>
                              <span>{b.upstreamModel}</span>
                            </span>
                          ))
                        : [
                            <span
                              key={b.backendId}
                              className="inline-flex items-center gap-1 rounded border border-border-soft bg-background px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground"
                            >
                              {b.upstreamModel}
                            </span>,
                          ],
                    )}
                  </div>
                )}
              </div>
              {hasActive(pool) && (
                <button
                  type="button"
                  onClick={() => void reset(pool.providerId)}
                  disabled={resetting !== null}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-[7px] border border-border bg-paper px-2.5 py-1 text-[11.5px] text-muted-foreground transition-colors hover:bg-selected hover:text-foreground disabled:opacity-40"
                >
                  {resetting === pool.providerId ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <RotateCcw className="h-3 w-3" />
                  )}
                  {t('settings.providerKeys.resetAll', 'Resume all')}
                </button>
              )}
            </div>

            <div className="divide-y divide-border-soft">
              {pool.keys.map((key) => {
                const active = activeCooldowns(key)
                const worst = active[0] ?? null
                const dotKey = worst?.class ?? (key.draining ? 'draining' : 'serving')
                const nowMs = fetchedAt ?? Date.now()
                return (
                  <div key={key.id} className="flex items-start gap-3 py-2.5" data-testid={`provider-key-${key.id}`}>
                    <span
                      className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ background: DOT[dotKey] }}
                      aria-hidden
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-2">
                        <span className="font-mono text-[12px] text-foreground">{key.hint}</span>
                        <span className="font-mono text-[10.5px] text-faint">{key.id}</span>
                        <span className="text-[10.5px] text-faint">
                          {t('settings.providerKeys.position', 'priority {{n}}', { n: key.position + 1 })}
                        </span>
                        {key.draining && active.length === 0 && (
                          <span
                            className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
                            data-testid={`provider-key-draining-${key.id}`}
                          >
                            {t('settings.providerKeys.draining', 'Draining (soft limit)')}
                          </span>
                        )}
                      </div>
                      {active.length === 0 ? (
                        <p className="mt-0.5 text-[11.5px] text-muted-foreground">
                          {key.draining
                            ? t('settings.providerKeys.drainingHint', 'Above soft watermark; cooler keys serve first')
                            : t('settings.providerKeys.serving', 'Serving')}
                        </p>
                      ) : (
                        active.map((c) => (
                          <p
                            key={`${c.model ?? '*'}-${c.at}`}
                            className="mt-0.5 text-[11.5px] text-ink-2"
                            data-testid={`provider-key-cooldown-${key.id}`}
                          >
                            {t(`settings.providerKeys.class.${c.class}`, CLASS_LABEL[c.class] ?? c.class)}
                            {' · '}
                            {c.model
                              ? t('settings.providerKeys.scopeModel', 'model {{model}}', { model: c.model })
                              : t('settings.providerKeys.scopeKey', 'whole key')}
                            {' · '}
                            <span className="font-mono tabular-nums">
                              {t('settings.providerKeys.resumesIn', 'resumes in {{left}}', {
                                left: fmtLeft(c.until, nowMs),
                              })}
                            </span>
                            {c.strikes > 1 && (
                              <>
                                {' · '}
                                {t('settings.providerKeys.strikes', '{{n}} in a row', { n: c.strikes })}
                              </>
                            )}
                            {' · '}
                            <span className="font-mono">{c.status}</span>
                            {c.error && (
                              <span className="text-faint" title={c.error}>
                                {' '}
                                {fmtUpstreamError(c.error)}
                              </span>
                            )}
                          </p>
                        ))
                      )}

                      {key.usage && (
                        <div
                          className="mt-2 space-y-1.5 rounded-[8px] border border-border-soft bg-background/60 p-2.5"
                          data-testid={`provider-key-usage-${key.id}`}
                        >
                          <div className="flex flex-wrap gap-3">
                            {key.usage.rolling && (
                              <UsageWindowBar
                                label={t('settings.providerKeys.windowRolling', '5h rolling')}
                                window={key.usage.rolling}
                                softLimit={softLimit}
                                now={nowMs}
                              />
                            )}
                            {key.usage.weekly && (
                              <UsageWindowBar
                                label={t('settings.providerKeys.windowWeekly', 'Weekly')}
                                window={key.usage.weekly}
                                softLimit={softLimit}
                                now={nowMs}
                              />
                            )}
                            {key.usage.monthly && (
                              <UsageWindowBar
                                label={t('settings.providerKeys.windowMonthly', 'Monthly')}
                                window={key.usage.monthly}
                                softLimit={softLimit}
                                now={nowMs}
                              />
                            )}
                          </div>
                          {key.usage.error && (
                            <p className="font-mono text-[10.5px] text-destructive">
                              {t('settings.providerKeys.probeError', 'Usage probe error: {{error}}', {
                                error: key.usage.error,
                              })}
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="shrink-0 text-right">
                      <p className="font-mono text-[11px] text-muted-foreground tabular-nums">
                        {key.ok} / {key.failed}
                      </p>
                      <p className="font-mono text-[10.5px] text-faint tabular-nums">{fmtClock(key.lastUsedAt)}</p>
                    </div>
                    {active.length > 0 && (
                      <button
                        type="button"
                        onClick={() => void reset(pool.providerId, key.id)}
                        disabled={resetting !== null}
                        aria-label={t('settings.providerKeys.resetKey', 'Resume this key')}
                        className="shrink-0 rounded-[7px] border border-border bg-paper px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-selected hover:text-foreground disabled:opacity-40"
                      >
                        {resetting === key.id ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          t('settings.providerKeys.resetKey', 'Resume this key')
                        )}
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          </SettingCard>
        )
      })}

      {/* Once for the screen, not once per provider card. */}
      {!!pools?.length && (
        <p className="text-[10.5px] text-faint">
          {t(
            'settings.providerKeys.countsLegend',
            'ok / failed calls since the gateway started, and when the key was last used.',
          )}
        </p>
      )}
    </div>
  )
}
