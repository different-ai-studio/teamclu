import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, LogIn, Package, QrCode } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  CAPABILITY_PACK_LOGIN_MODES,
  isInteractiveLoginMode,
  isOrgRequiredPack,
  isPartnerManagedPack,
  type CapabilityPack,
  type CapabilityPackConnector,
  type CapabilityPackLoginMode,
  type CapabilityPackWrite,
} from '@/lib/backend/cloud-api/capability-packs'
import { probeManagedConnector, type ConnectorProbe } from '@/lib/daemon/capability-connectors'
import { loginFieldsFor, normalizeLoginArgs, splitArgv } from '@/lib/capability-packs/login'
import { connectorsNeedingAuth } from '@/lib/capability-packs/auth-prompt'
import { openCapabilityPackTest } from '@/lib/capability-packs/open-pack-test'
import { assembleCapabilityPackTestPrompt, packReadyToTest } from '@/lib/capability-packs/test-prompt'
import {
  isPendingBuiltinPack,
  mergeBuiltinSkillPins,
  resolveBuiltinCapabilityPack,
} from '@/lib/capability-packs/builtins'
import { BAIDU_DRIVE_PACK_SLUG } from '@/lib/capability-packs/baidu-drive'
import { DOUYIN_PACK_SLUG } from '@/lib/capability-packs/douyin'
import { ELEVENLABS_PACK_SLUG } from '@/lib/capability-packs/elevenlabs'
import { JIANYING_MCP_SERVER, JIANYING_PACK_SLUG } from '@/lib/capability-packs/jianying'
import { JIMENG_PACK_SLUG } from '@/lib/capability-packs/jimeng'
import { OPS_MCP_PACK_SLUG, OPS_MCP_SERVERS } from '@/lib/capability-packs/ops-mcp'
import { QUARK_PACK_SLUG } from '@/lib/capability-packs/quarkclouddrive'
import { remoteMcpPackServers } from '@/lib/capability-packs/remote-mcp-packs'
import { resolveWecomCapabilityPack } from '@/lib/capability-packs/wecom'
import { XIAOHONGSHU_PACK_SLUG } from '@/lib/capability-packs/xiaohongshu'
import { ZHIHU_PACK_SLUG } from '@/lib/capability-packs/zhihu'
import { useTeamPermissions } from '@/lib/team/team-permissions'
import { useTeamShareBrowserStore } from '@/stores/team-share-browser'
import { EMPTY_PROBES, useCapabilityPackAuthStore } from '@/stores/capability-pack-auth'
import { describeQuickSessionFailure } from '@/lib/session/create-quick-session'
import { cn } from '@/lib/utils'
import { PackGlyph, PackGroupLabel } from './capability-pack-parts'
import { confirmLoginLabel, connectorLoginHint, LoginOutput, loginCopy, useConnectorLogin } from './capability-pack-login'

function statusText(status: ConnectorProbe['status'] | 'unknown'): { key: string; fallback: string } {
  switch (status) {
    case 'not_installed':
      return { key: 'teamShare.packsStatusNotInstalled', fallback: 'Not installed' }
    case 'version_too_low':
      return { key: 'teamShare.packsStatusVersionLow', fallback: 'Version too low' }
    case 'not_logged_in':
      return { key: 'teamShare.packsStatusLoggedOut', fallback: 'Not signed in' }
    case 'available':
      return { key: 'teamShare.packsStatusAvailable', fallback: 'Available' }
    default:
      return { key: 'teamShare.packsStatusUnknown', fallback: 'Checking…' }
  }
}

const STATUS_DOT: Record<ConnectorProbe['status'] | 'unknown', string> = {
  available: 'bg-emerald-500',
  not_logged_in: 'bg-amber-500',
  version_too_low: 'bg-amber-500',
  not_installed: 'bg-muted-foreground/40',
  unknown: 'animate-pulse bg-muted-foreground/40',
}

function loginModeLabel(mode: CapabilityPackLoginMode): { key: string; fallback: string } {
  switch (mode) {
    case 'qrcode':
      return { key: 'teamShare.packsLoginModeQrcode', fallback: 'QR code' }
    case 'browser':
      return { key: 'teamShare.packsLoginModeBrowser', fallback: 'Browser' }
    case 'device_code':
      return { key: 'teamShare.packsLoginModeDevice', fallback: 'Device code' }
    case 'token':
      return { key: 'teamShare.packsLoginModeToken', fallback: 'Token in an environment variable' }
    default:
      return { key: 'teamShare.packsLoginModeNone', fallback: 'No sign-in' }
  }
}

function loginModeHint(mode: CapabilityPackLoginMode): { key: string; fallback: string } {
  switch (mode) {
    case 'qrcode':
      return {
        key: 'teamShare.packsLoginModeQrcodeHint',
        fallback: 'The CLI writes a QR code image. The arguments end in --output-qrcode; it is added if missing.',
      }
    case 'browser':
      return {
        key: 'teamShare.packsLoginModeBrowserHint',
        fallback: 'The CLI opens a browser on the member’s machine and waits for the callback, e.g. wrangler login.',
      }
    case 'device_code':
      return {
        key: 'teamShare.packsLoginModeDeviceHint',
        fallback: 'The CLI prints a link and a one-time code. Members see both while it waits.',
      }
    case 'token':
      return {
        key: 'teamShare.packsLoginModeTokenHint',
        fallback: 'Members put the token in the key vault; there is no sign-in command. A check is optional.',
      }
    default:
      return { key: 'teamShare.packsLoginModeNoneHint', fallback: 'The CLI works without signing in.' }
  }
}

const SERVER_ROW_CLASS = 'rounded-[14px] border border-border bg-paper p-3.5 text-[12.5px] text-ink-2'

function ConnectorCard({
  connector,
  probe,
  onRefresh,
}: {
  connector: CapabilityPackConnector
  probe: ConnectorProbe | null
  onRefresh: () => Promise<void>
}) {
  const { t } = useTranslation()
  const status = probe?.status ?? 'unknown'
  const label = statusText(status)
  const login = useConnectorLogin(connector, () => void onRefresh())
  const copy = loginCopy(connector.loginMode)
  const hint = connectorLoginHint(connector)
  const source =
    connector.key === 'douyin-open-cli' ||
    connector.key === 'dreamina' ||
    connector.key === 'bdpan' ||
    connector.key === 'quarkclouddrive' ||
    connector.key === 'zhihu-cli'
      ? { key: 'teamShare.packsSourceOfficial', fallback: 'Source official installer · {{bin}}' }
      : connector.key === 'xhs'
        ? { key: 'teamShare.packsSourceUv', fallback: 'Source uv · {{bin}}' }
        : { key: 'teamShare.packsSource', fallback: 'Source npm · {{bin}} {{args}}' }
  const interactive = isInteractiveLoginMode(connector.loginMode)
  const [checking, setChecking] = React.useState(false)
  return (
    <div className="rounded-[14px] border border-border bg-paper p-3.5">
      <div className="flex items-baseline justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate font-mono text-[12.5px] text-foreground">{connector.npmPackage}</div>
          <div className="mt-0.5 font-mono text-[11px] text-faint">
            {t('teamShare.packsLocked', 'locked {{version}}', { version: connector.lockedVersion })}
            {probe?.installedVersion
              ? ` · ${t('teamShare.packsInstalledVersion', 'installed {{version}}', { version: probe.installedVersion })}`
              : ''}
          </div>
        </div>
        <span className="flex shrink-0 items-center gap-1.5 text-[12px] text-ink-2">
          <span className={cn('h-1.5 w-1.5 rounded-full', STATUS_DOT[status])} />
          {t(label.key, label.fallback)}
        </span>
      </div>
      <div className="mt-2 text-[12px] text-muted-foreground">
        {t(source.key, source.fallback, {
          bin: connector.detectBin,
          args: connector.detectArgs.join(' '),
        })}
        {' · '}
        {t(loginModeLabel(connector.loginMode).key, loginModeLabel(connector.loginMode).fallback)}
      </div>
      {probe?.updateAvailable ? (
        <div className="mt-2 text-[12.5px] text-ink-2">
          {t('teamShare.packsUpdateAvailable', 'A newer locked version is in the catalog. Upgrade only when you choose to.')}
        </div>
      ) : null}
      {probe?.detail ? (
        <div className="mt-2 text-[12.5px] text-muted-foreground">{probe.detail}</div>
      ) : null}
      {status === 'not_logged_in' || login.view ? (
        <div className="mt-3 space-y-2">
          <p className="text-[12.5px] text-muted-foreground">{t(hint.key, hint.fallback)}</p>
          <div className="flex flex-wrap gap-2">
            {interactive ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void login.start()}
                disabled={login.running}
              >
                {connector.loginMode === 'qrcode' ? (
                  <QrCode className="mr-1.5 h-3.5 w-3.5" />
                ) : (
                  <LogIn className="mr-1.5 h-3.5 w-3.5" />
                )}
                {login.running
                  ? t('teamShare.packsLoginWaiting', 'Waiting for sign-in…')
                  : t(copy.action.key, copy.action.fallback)}
              </Button>
            ) : connector.loginMode === 'token' ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={checking}
                onClick={() => {
                  setChecking(true)
                  void onRefresh().finally(() => setChecking(false))
                }}
              >
                {t(copy.action.key, copy.action.fallback)}
              </Button>
            ) : null}
            {login.awaitingScan ? (
              <Button type="button" size="sm" onClick={() => void login.confirm()} disabled={login.running}>
                {t(
                  confirmLoginLabel(login.awaitingScan, login.view?.output ?? '').key,
                  confirmLoginLabel(login.awaitingScan, login.view?.output ?? '').fallback,
                )}
              </Button>
            ) : null}
            {login.running ? (
              <Button type="button" variant="ghost" size="sm" onClick={() => void login.cancel()}>
                {t('common.cancel', 'Cancel')}
              </Button>
            ) : null}
          </div>
          {login.view?.qrPngBase64 && login.view.exitCode !== null && login.view.exitCode !== 0 ? null : login.view?.qrPngBase64 ? (
            <img
              alt={t('teamShare.packsQrCaption', 'Sign-in QR code')}
              src={`data:image/png;base64,${login.view.qrPngBase64}`}
              className="h-40 w-40 rounded-md border border-border bg-paper"
            />
          ) : null}
          {login.view ? <LoginOutput view={login.view} note={login.note} /> : null}
        </div>
      ) : null}
    </div>
  )
}

export function CapabilityPackDetail({ slug }: { slug: string }) {
  const { t, i18n } = useTranslation()
  const catalogPack = useTeamShareBrowserStore((s) => s.packs.items.find((item) => item.slug === slug) ?? null)
  const packsLoaded = useTeamShareBrowserStore((s) => s.packs.loaded && !s.packs.loading)
  const install = useTeamShareBrowserStore((s) => s.installCapabilityPack)
  const uninstall = useTeamShareBrowserStore((s) => s.uninstallCapabilityPack)
  const remove = useTeamShareBrowserStore((s) => s.deleteCapabilityPack)
  const update = useTeamShareBrowserStore((s) => s.updateCapabilityPack)
  const create = useTeamShareBrowserStore((s) => s.createCapabilityPack)
  const skillRegistry = useTeamShareBrowserStore((s) => s.skillRegistry)
  const loadSection = useTeamShareBrowserStore((s) => s.loadSection)
  const openDetail = useTeamShareBrowserStore((s) => s.openDetail)
  const { canManageTeam } = useTeamPermissions()
  const pack = React.useMemo((): CapabilityPack | null => {
    if (catalogPack) return catalogPack
    if (!packsLoaded) return null
    // Pending official packs are an admin catalog row. Members must not open
    // a pack the team has not added.
    if (!canManageTeam) return null
    const resolved = resolveBuiltinCapabilityPack(slug, skillRegistry)
    if (!resolved?.pack.displayName) return null
    return {
      id: `builtin:${slug}`,
      teamId: '',
      slug,
      displayName: resolved.pack.displayName,
      summary: resolved.pack.summary ?? '',
      skills: resolved.pack.skills ?? [],
      connectors: resolved.pack.connectors ?? [],
      installed: false,
      createdBy: null,
      updatedBy: null,
      createdAt: null,
      updatedAt: null,
    }
  }, [catalogPack, packsLoaded, slug, skillRegistry, canManageTeam])
  const pendingCatalog = pack != null && isPendingBuiltinPack(pack)
  const partnerManaged = isPartnerManagedPack(pack)
  const orgRequired = isOrgRequiredPack(pack)
  const noteProbes = useCapabilityPackAuthStore((s) => s.noteProbes)
  const openAuth = useCapabilityPackAuthStore((s) => s.open)
  const probes = useCapabilityPackAuthStore((s) => s.probesByPack[slug] ?? EMPTY_PROBES)
  const [busy, setBusy] = React.useState(false)
  const [testing, setTesting] = React.useState(false)

  const refresh = React.useCallback(async (connectors: CapabilityPackConnector[]) => {
    const next: Record<string, ConnectorProbe> = {}
    await Promise.all(
      connectors.map(async (connector) => {
        try {
          next[connector.key] = await probeManagedConnector(connector)
        } catch (err) {
          next[connector.key] = {
            status: 'not_installed',
            installedVersion: null,
            updateAvailable: false,
            detail: err instanceof Error ? err.message : String(err),
          }
        }
      }),
    )
    noteProbes(slug, next)
  }, [noteProbes, slug])

  React.useEffect(() => {
    void loadSection('skills', { force: false })
  }, [loadSection])

  React.useEffect(() => {
    if (!pack) return
    void refresh(pack.connectors)
  }, [pack, refresh])

  async function onInstall() {
    setBusy(true)
    try {
      await install(slug)
      if (pack) await refresh(pack.connectors)
      toast.success(t('teamShare.packsInstalled', 'Installed on this machine'))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
      if (pack) await refresh(pack.connectors)
    } finally {
      setBusy(false)
    }
  }

  if (!pack) {
    return (
      <div className="px-6 py-10 text-[13px] text-muted-foreground">
        {t('teamShare.packsMissing', 'This capability pack is not in the catalog.')}
      </div>
    )
  }

  const needsInstall =
    !pack.installed ||
    pack.connectors.some((connector) => {
      const probe = probes[connector.key]
      return !probe || probe.status === 'not_installed' || probe.status === 'version_too_low' || probe.updateAvailable
    })

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto">
      <div className="flex items-center gap-3 border-b border-border px-5 py-3">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7"
          onClick={() => openDetail({ kind: 'pack-catalog' })}
          title={t('common.back', '返回')}
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <div className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground">
          {t('teamShare.packs', 'Capability packs')}
        </div>
      </div>
      <div className="mx-auto w-full max-w-[760px] space-y-7 px-6 py-7">
        <header className="flex items-start gap-4">
          <PackGlyph slug={pack.slug} name={pack.displayName} className="h-14 w-14 rounded-[14px] text-[22px]" />
          <div className="min-w-0 flex-1 space-y-3">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-[20px] font-bold leading-7 text-foreground">{pack.displayName}</h1>
                {partnerManaged ? (
                  <span className="rounded-[4px] border border-border bg-panel px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">
                    {orgRequired
                      ? t('teamShare.packsPartnerOrgRequired', 'Managed by {{partner}} · Auto-enabled for all members', {
                          partner: pack.managedByPartner,
                        })
                      : t('teamShare.packsPartnerManaged', 'Managed by {{partner}}', {
                          partner: pack.managedByPartner,
                        })}
                  </span>
                ) : null}
              </div>
              {pack.summary ? (
                <p className="mt-1 text-[13px] leading-relaxed text-ink-2">{pack.summary}</p>
              ) : null}
            </div>
            {pendingCatalog ? (
              <div className="space-y-2">
                <p className="text-[12.5px] leading-relaxed text-muted-foreground">
                  {t(
                    'teamShare.packsPendingCatalog',
                    'This pack is not in the team catalog yet. After an admin adds it, each member installs it for themselves.',
                  )}
                </p>
                {canManageTeam ? (
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      const resolved = resolveBuiltinCapabilityPack(slug, skillRegistry)
                      if (!resolved) return
                      setBusy(true)
                      void create(resolved.pack)
                        .then(() => {
                          toast.success(
                            t('teamShare.packsAdded', 'Added to the team catalog. Each member installs it for themselves.'),
                          )
                          if (resolved.missingSkillSlugs.length) {
                            toast.message(
                              t('teamShare.packsMissingSkills', '{{count}} skills are not in the team registry yet: {{slugs}}', {
                                count: resolved.missingSkillSlugs.length,
                                slugs: resolved.missingSkillSlugs.join(', '),
                              }),
                            )
                          }
                        })
                        .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
                        .finally(() => setBusy(false))
                    }}
                  >
                    {t('teamShare.packsSave', 'Add to team')}
                  </Button>
                ) : null}
              </div>
            ) : null}
            {pendingCatalog ? null : (
              <div className="flex flex-wrap items-center gap-2">
                {connectorsNeedingAuth(pack, probes).length > 0 ? (
                  <Button type="button" size="sm" onClick={() => openAuth(pack.slug)}>
                    {t('teamShare.packsAuthorize', 'Authorize')}
                  </Button>
                ) : packReadyToTest(pack, probes) ? (
                  <Button
                    type="button"
                    size="sm"
                    disabled={testing}
                    onClick={() => {
                      const chinese = i18n.language.toLowerCase().startsWith('zh')
                      const bins = [...new Set(pack.connectors.map((connector) => connector.detectBin).filter(Boolean))]
                      const named = bins.join(chinese ? '、' : ', ')
                      const skills = pack.skills.map((skill) => skill.slug)
                      const prompt = assembleCapabilityPackTestPrompt({
                        bins,
                        skillSlugs: skills,
                        separator: chinese ? '：' : ': ',
                        intro:
                          skills.length === 0
                            ? t(
                                'teamShare.packsTestIntroBare',
                                'Use the signed-in {{bins}} on this machine for a read-only connectivity check. Do not change any data',
                                { bins: named },
                              )
                            : t(
                                'teamShare.packsTestIntro',
                                'Use the signed-in {{bins}} on this machine for a read-only connectivity check. Do not change any data.',
                                { bins: named },
                              ),
                        identity: t('teamShare.packsTestIdentity', 'Confirm who is signed in.'),
                        checklistLead: t(
                          'teamShare.packsTestChecklist',
                          'Run one read-only check for each item below, then summarize:',
                        ),
                      })
                      setTesting(true)
                      void openCapabilityPackTest(prompt)
                        .then((result) => {
                          if (result.ok) return
                          const failure = describeQuickSessionFailure(result.reason, (key, fallback) => t(key, fallback))
                          toast.error(failure.title, { description: failure.description })
                        })
                        .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
                        .finally(() => setTesting(false))
                    }}
                  >
                    {testing
                      ? t('teamShare.packsTesting', 'Opening…')
                      : t('teamShare.packsTest', 'Test')}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant={needsInstall ? 'default' : 'outline'}
                  onClick={() => void onInstall()}
                  disabled={busy}
                >
                  {busy
                    ? t('teamShare.packsInstalling', 'Installing…')
                    : needsInstall
                      ? t('teamShare.packsInstall', 'Install for me')
                      : t('teamShare.packsReinstall', 'Install again')}
                </Button>
                {pack.installed && !partnerManaged ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      setBusy(true)
                      void uninstall(slug)
                        .then(() => toast.success(t('teamShare.packsRemovedSkillsStay', 'Removed from this machine. Skills that were installed stay installed.')))
                        .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
                        .finally(() => setBusy(false))
                    }}
                  >
                    {t('teamShare.packsUninstall', 'Uninstall')}
                  </Button>
                ) : null}
                {canManageTeam && !partnerManaged ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="text-muted-foreground"
                    disabled={busy}
                    onClick={() => {
                      setBusy(true)
                      void remove(slug)
                        .then(() => toast.success(t('teamShare.packsDeleteDone', 'Removed from the team catalog')))
                        .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
                        .finally(() => setBusy(false))
                    }}
                  >
                    {t('teamShare.packsDelete', 'Remove from team')}
                  </Button>
                ) : null}
              </div>
            )}
          </div>
        </header>
        <section>
          <PackGroupLabel>{t('teamShare.packsConnectors', 'Connectors')}</PackGroupLabel>
          {pack.slug === OPS_MCP_PACK_SLUG ? (
            <ul className="space-y-2">
              {OPS_MCP_SERVERS.map((server) => (
                <li key={server.name} className={SERVER_ROW_CLASS}>
                  <span className="font-mono">{server.name}</span>
                  <span className="text-faint"> · {server.description}</span>
                  <div className="mt-1 break-all font-mono text-[11px] text-muted-foreground">{server.url}</div>
                </li>
              ))}
            </ul>
          ) : pack.slug === JIANYING_PACK_SLUG ? (
            <ul className="space-y-2">
              <li className={SERVER_ROW_CLASS}>
                <span className="font-mono">{JIANYING_MCP_SERVER.name}</span>
                <span className="text-faint"> · {JIANYING_MCP_SERVER.description}</span>
                <div className="mt-1 break-all font-mono text-[11px] text-muted-foreground">
                  {JIANYING_MCP_SERVER.command} {JIANYING_MCP_SERVER.args.join(' ')}
                </div>
              </li>
            </ul>
          ) : remoteMcpPackServers(pack.slug) ? (
            <ul className="space-y-2">
              {remoteMcpPackServers(pack.slug)?.map((server) => (
                <li key={server.name} className={SERVER_ROW_CLASS}>
                  <span className="font-mono">{server.name}</span>
                  <span className="text-faint"> · {server.description}</span>
                  <div className="mt-1 break-all font-mono text-[11px] text-muted-foreground">{server.url}</div>
                </li>
              ))}
            </ul>
          ) : pack.connectors.length === 0 ? (
            <p className="text-[12.5px] text-muted-foreground">
              {t('teamShare.packsEmptyConnectors', 'This pack has no CLI connector.')}
            </p>
          ) : (
            <div className="space-y-2">
              {pack.connectors.map((connector) => (
                <ConnectorCard
                  key={connector.key}
                  connector={connector}
                  probe={probes[connector.key] ?? null}
                  onRefresh={() => refresh(pack.connectors)}
                />
              ))}
            </div>
          )}
        </section>
        <section>
          <PackGroupLabel count={pack.skills.length || undefined}>{t('teamShare.packsSkills', 'Skills')}</PackGroupLabel>
          {pack.skills.length === 0 ? (
            <p className="text-[12.5px] text-muted-foreground">
              {t('teamShare.packsNoSkills', 'No registry skills are pinned yet.')}
            </p>
          ) : (
            <ul className="flex flex-wrap gap-1.5">
              {pack.skills.map((skill) => (
                <li
                  key={skill.slug}
                  className="rounded-[7px] border border-border bg-paper px-2 py-1 font-mono text-[11.5px] text-ink-2"
                >
                  {skill.slug}
                  <span className="text-faint"> · v{skill.version}</span>
                </li>
              ))}
            </ul>
          )}
          <TemplateSkillGaps
            slug={pack.slug}
            pinned={pack.skills}
            registry={skillRegistry}
            canManage={canManageTeam && !pendingCatalog && !partnerManaged}
            onSync={(skills) => {
              void update(slug, { skills })
                .then(() => toast.success(t('teamShare.packsSkillsSynced', 'Pinned the registry skills that belong in this pack.')))
                .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
            }}
          />
        </section>
        <section>
          <PackGroupLabel>{t('teamShare.packsNotes', 'Before you install')}</PackGroupLabel>
          <div className="space-y-2 rounded-[14px] bg-panel/60 px-4 py-3.5">
            {pack.slug === DOUYIN_PACK_SLUG ? (
              <p className="text-[12.5px] leading-relaxed text-ink-2">
                {t(
                  'teamShare.packsDouyinNote',
                  'Install runs the official Douyin installer. The command is douyin-open-cli. After you scan, click “I have scanned”. The sign-in lasts about a day and stays on this machine.',
                )}
              </p>
            ) : pack.slug === XIAOHONGSHU_PACK_SLUG ? (
              <p className="text-[12.5px] leading-relaxed text-ink-2">
                {t(
                  'teamShare.packsXhsNote',
                  'Install needs uv on this machine. Sign-in draws a QR code in the panel; scan it with the Xiaohongshu app. This is a community CLI, and the site sometimes asks for a verification check.',
                )}
              </p>
            ) : pack.slug === JIMENG_PACK_SLUG ? (
              <p className="text-[12.5px] leading-relaxed text-ink-2">
                {t(
                  'teamShare.packsJimengNote',
                  'Install runs the official Dreamina installer. The command is dreamina. Authorize in the browser, then click “I have authorized”. On Windows, Git Bash has to be installed first. The sign-in stays on this machine.',
                )}
              </p>
            ) : pack.slug === ELEVENLABS_PACK_SLUG ? (
              <p className="text-[12.5px] leading-relaxed text-ink-2">
                {t(
                  'teamShare.packsElevenlabsNote',
                  'Install adds the official ElevenLabs CLI. Sign-in opens a browser on this machine. Official skills are pinned when the team registry already has them. The hosted MCP needs a client metadata document TeamClu does not publish, so this pack uses the CLI.',
                )}
              </p>
            ) : pack.slug === BAIDU_DRIVE_PACK_SLUG ? (
              <p className="text-[12.5px] leading-relaxed text-ink-2">
                {t(
                  'teamShare.packsBaiduDriveNote',
                  'Install adds the official baidu-drive skill and the bdpan CLI. Confirm the security notice, open the authorization link, and finish in the browser. File operations stay in /apps/bdpan/. Supported on macOS, Linux, and Windows WSL. Native Windows is not supported.',
                )}
              </p>
            ) : pack.slug === QUARK_PACK_SLUG ? (
              <p className="text-[12.5px] leading-relaxed text-ink-2">
                {t(
                  'teamShare.packsQuarkNote',
                  'Install adds the official quarkclouddrive skill and its CLI. Sign-in opens a browser for OAuth and does not store the password. Supported on macOS, Linux, and Windows WSL. Native Windows is not supported.',
                )}
              </p>
            ) : pack.slug === ZHIHU_PACK_SLUG ? (
              <p className="text-[12.5px] leading-relaxed text-ink-2">
                {t(
                  'teamShare.packsZhihuNote',
                  'Install downloads the official Zhihu skill and runs its setup. The command is zhihu-cli. Sign-in opens a Zhihu authorize page and shows a user code; approve it in the browser. The credential is an Access Secret, stored in this machine’s keychain. Windows ARM64 is not supported. A machine with no system keychain needs ZHIHU_ACCESS_SECRET.',
                )}
              </p>
            ) : null}
            {pack.slug === OPS_MCP_PACK_SLUG ? (
              <p className="text-[12.5px] leading-relaxed text-ink-2">
                {t(
                  'teamShare.packsOpsMcpNote',
                  'Install adds both remote MCP servers for this machine’s agent. Sign in with WeCom. TeamClu does not keep that login.',
                )}
              </p>
            ) : pack.slug === JIANYING_PACK_SLUG ? (
              <p className="text-[12.5px] leading-relaxed text-ink-2">
                {t(
                  'teamShare.packsJianyingNote',
                  'Install adds the local 剪映 MCP for this machine’s agent. It runs on the macOS or Windows computer where 剪映 is installed. Sign-in stays in the 剪映 app. The companion skill is pinned when the team registry already has jianying-create. The official guide does not publish a download URL for the skill zip, so this pack does not fetch it.',
                )}
              </p>
            ) : remoteMcpPackServers(pack.slug) ? (
              <p className="text-[12.5px] leading-relaxed text-ink-2">
                {t(
                  'teamShare.packsRemoteOauthMcpNote',
                  'Install adds the official remote MCP for this machine’s agent. Ask the agent in a chat to connect it, and the vendor’s browser sign-in opens. Tokens stay on this machine.',
                )}
              </p>
            ) : (
              <p className="text-[12.5px] leading-relaxed text-ink-2">
                {t('teamShare.packsSkillInstallNote', 'Install uses the same team skill install as the skills list, onto this machine’s agent. Shared team agents are not installed for you.')}
              </p>
            )}
            <p className="text-[12.5px] leading-relaxed text-muted-foreground">
              {t('teamShare.packsCredentialsStayLocal', 'Credentials stay with the external CLI. TeamClu does not upload them.')}
            </p>
          </div>
        </section>
      </div>
    </div>
  )
}

function TemplateSkillGaps({
  slug,
  pinned,
  registry,
  canManage,
  onSync,
}: {
  slug: string
  pinned: { slug: string; version: number }[]
  registry: { slug: string; latestVersion: number | null }[]
  canManage: boolean
  onSync: (skills: { slug: string; version: number }[]) => void
}) {
  const { t } = useTranslation()
  const gaps = mergeBuiltinSkillPins(slug, pinned, registry)
  if (!gaps || (gaps.missingFromRegistry.length === 0 && gaps.unpinnedSlugs.length === 0)) return null
  return (
    <div className="mt-2 space-y-2">
      {gaps.missingFromRegistry.length > 0 ? (
        <p className="text-[12.5px] text-muted-foreground">
          {t('teamShare.packsMissingSkills', '{{count}} skills are not in the team registry yet: {{slugs}}', {
            count: gaps.missingFromRegistry.length,
            slugs: gaps.missingFromRegistry.join(', '),
          })}
        </p>
      ) : null}
      {gaps.unpinnedSlugs.length > 0 ? (
        <p className="text-[12.5px] text-muted-foreground">
          {t('teamShare.packsUnpinnedSkills', '{{count}} skills are in the registry but not pinned yet: {{slugs}}', {
            count: gaps.unpinnedSlugs.length,
            slugs: gaps.unpinnedSlugs.join(', '),
          })}
        </p>
      ) : null}
      {canManage && gaps.unpinnedSlugs.length > 0 ? (
        <Button type="button" variant="outline" size="sm" onClick={() => onSync(gaps.skills)}>
          {t('teamShare.packsSyncSkills', 'Pin registry skills')}
        </Button>
      ) : null}
    </div>
  )
}

export function CapabilityPackCreate() {
  const { t } = useTranslation()
  const { canManageTeam } = useTeamPermissions()
  const create = useTeamShareBrowserStore((s) => s.createCapabilityPack)
  const openDetail = useTeamShareBrowserStore((s) => s.openDetail)
  const skillRegistry = useTeamShareBrowserStore((s) => s.skillRegistry)
  const loadSection = useTeamShareBrowserStore((s) => s.loadSection)
  const [slug, setSlug] = React.useState('')
  const [displayName, setDisplayName] = React.useState('')
  const [summary, setSummary] = React.useState('')
  const [npmPackage, setNpmPackage] = React.useState('')
  const [lockedVersion, setLockedVersion] = React.useState('')
  const [detectBin, setDetectBin] = React.useState('')
  const [minVersion, setMinVersion] = React.useState('')
  const [detectArgs, setDetectArgs] = React.useState('--version')
  const [loginMode, setLoginMode] = React.useState<CapabilityPackLoginMode>('none')
  const [loginArgs, setLoginArgs] = React.useState('')
  const [loginCheckArgs, setLoginCheckArgs] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const loginFields = loginFieldsFor(loginMode)
  const modeHint = loginModeHint(loginMode)

  React.useEffect(() => {
    void loadSection('skills', { force: true })
  }, [loadSection])

  if (!canManageTeam) {
    return (
      <div className="px-6 py-10 text-[13px] text-muted-foreground">
        {t('teamShare.packsAdminOnly', 'Only a team owner or admin can add a pack. Members install it for themselves.')}
      </div>
    )
  }

  async function submit(input: CapabilityPackWrite): Promise<boolean> {
    setBusy(true)
    try {
      await create(input)
      toast.success(t('teamShare.packsAdded', 'Added to the team catalog. Each member installs it for themselves.'))
      return true
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
      return false
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto">
      <div className="flex items-center gap-3 border-b border-border px-5 py-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <Package className="h-[17px] w-[17px]" />
        </span>
        <div>
          <div className="text-[11px] font-medium uppercase tracking-wide text-faint">
            {t('teamShare.packs', 'Capability packs')}
          </div>
          <div className="text-[15px] font-bold text-foreground">
            {t('teamShare.packsCreateTitle', 'Add a capability pack')}
          </div>
        </div>
      </div>
      <form
        className="mx-auto w-full max-w-[640px] space-y-4 px-6 py-6"
        onSubmit={(event) => {
          event.preventDefault()
          const connectors: CapabilityPackConnector[] = npmPackage
            ? [
                {
                  key: slug || 'cli',
                  npmPackage: npmPackage.trim(),
                  lockedVersion: lockedVersion.trim(),
                  detectBin: detectBin.trim(),
                  detectArgs: splitArgv(detectArgs).length ? splitArgv(detectArgs) : ['--version'],
                  minVersion: minVersion.trim() || lockedVersion.trim(),
                  loginCheckArgs: loginFields.allowsLoginCheck ? splitArgv(loginCheckArgs) : [],
                  loginArgs: normalizeLoginArgs(loginMode, splitArgv(loginArgs)),
                  loginMode,
                  source: 'npm',
                  registryUrl: null,
                },
              ]
            : []
          void submit({
            slug: slug.trim(),
            displayName: displayName.trim(),
            summary: summary.trim(),
            skills: [],
            connectors,
          })
        }}
      >
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => {
            const resolved = resolveWecomCapabilityPack(skillRegistry)
            void submit(resolved.pack).then((ok) => {
              if (ok && resolved.missingSkillSlugs.length) {
                toast.message(
                  t('teamShare.packsMissingSkills', '{{count}} skills are not in the team registry yet: {{slugs}}', {
                    count: resolved.missingSkillSlugs.length,
                    slugs: resolved.missingSkillSlugs.join(', '),
                  }),
                )
              }
            })
          }}
        >
          {t('teamShare.packsAddWecom', 'Add the WeCom pack')}
        </Button>
        <p className="text-[12px] text-muted-foreground">
          {t('teamShare.packsAdminOnly', 'Only a team owner or admin can add a pack. Members install it for themselves.')}
        </p>
        <Field label={t('teamShare.packsSlug', 'Slug')}>
          <input value={slug} onChange={(e) => setSlug(e.target.value)} className={fieldClass} />
        </Field>
        <Field label={t('teamShare.packsDisplayName', 'Name')}>
          <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} className={fieldClass} />
        </Field>
        <Field label={t('teamShare.packsSummary', 'Summary')}>
          <input value={summary} onChange={(e) => setSummary(e.target.value)} className={fieldClass} />
        </Field>
        <Field label={t('teamShare.packsNpmPackage', 'npm package')}>
          <input value={npmPackage} onChange={(e) => setNpmPackage(e.target.value)} className={fieldClass} placeholder="@scope/cli" />
        </Field>
        <Field label={t('teamShare.packsVersion', 'Locked version')}>
          <input value={lockedVersion} onChange={(e) => setLockedVersion(e.target.value)} className={fieldClass} placeholder="1.2.3" />
        </Field>
        <Field label={t('teamShare.packsDetect', 'Command')}>
          <input value={detectBin} onChange={(e) => setDetectBin(e.target.value)} className={fieldClass} />
        </Field>
        <Field label={t('teamShare.packsDetectArgs', 'Version arguments')}>
          <input
            value={detectArgs}
            onChange={(e) => setDetectArgs(e.target.value)}
            className={`${fieldClass} font-mono`}
            placeholder="--version"
          />
        </Field>
        <Field label={t('teamShare.packsMinVersion', 'Minimum version')}>
          <input value={minVersion} onChange={(e) => setMinVersion(e.target.value)} className={fieldClass} />
        </Field>
        <Field label={t('teamShare.packsLoginMode', 'Sign-in method')}>
          <select
            value={loginMode}
            onChange={(e) => setLoginMode(e.target.value as CapabilityPackLoginMode)}
            className={fieldClass}
          >
            {CAPABILITY_PACK_LOGIN_MODES.map((mode) => {
              const label = loginModeLabel(mode)
              return (
                <option key={mode} value={mode}>
                  {t(label.key, label.fallback)}
                </option>
              )
            })}
          </select>
        </Field>
        <p className="-mt-2 text-[12px] text-muted-foreground">{t(modeHint.key, modeHint.fallback)}</p>
        {loginFields.needsLoginArgs ? (
          <Field label={t('teamShare.packsLoginArgs', 'Sign-in arguments')}>
            <input
              value={loginArgs}
              onChange={(e) => setLoginArgs(e.target.value)}
              className={`${fieldClass} font-mono`}
              placeholder={loginMode === 'qrcode' ? 'auth init --noninteractive --output-qrcode' : 'login'}
            />
          </Field>
        ) : null}
        {loginFields.allowsLoginCheck ? (
          <Field
            label={
              loginFields.needsLoginCheck
                ? t('teamShare.packsLoginCheckArgs', 'Sign-in check arguments')
                : t('teamShare.packsLoginCheckArgsOptional', 'Sign-in check arguments (optional)')
            }
          >
            <input
              value={loginCheckArgs}
              onChange={(e) => setLoginCheckArgs(e.target.value)}
              className={`${fieldClass} font-mono`}
              placeholder="whoami"
            />
          </Field>
        ) : null}
        {loginFields.allowsLoginCheck ? (
          <p className="-mt-2 text-[12px] text-muted-foreground">
            {t(
              'teamShare.packsLoginCheckHint',
              'Arguments only, without the command name; quote an argument that contains spaces. The check counts as signed in when it exits 0 and its first line is not “unauthorized”.',
            )}
          </p>
        ) : null}
        <div className="flex gap-2">
          <Button type="submit" disabled={busy}>
            {t('teamShare.packsSave', 'Add to team')}
          </Button>
          <Button type="button" variant="ghost" onClick={() => openDetail({ kind: 'pack-catalog' })}>
            {t('common.cancel', 'Cancel')}
          </Button>
        </div>
      </form>
    </div>
  )
}

const fieldClass =
  'w-full rounded-md border border-border bg-paper px-2.5 py-1.5 text-[13px] outline-none focus:border-foreground/30'

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-[12px] text-muted-foreground">{label}</span>
      {children}
    </label>
  )
}

export function packRowTitle(pack: CapabilityPack): string {
  return pack.displayName || pack.slug
}
