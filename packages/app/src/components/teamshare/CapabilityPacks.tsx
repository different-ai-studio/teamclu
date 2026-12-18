import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Copy, ExternalLink, LogIn, Package, QrCode } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  CAPABILITY_PACK_LOGIN_MODES,
  isInteractiveLoginMode,
  type CapabilityPack,
  type CapabilityPackConnector,
  type CapabilityPackLoginMode,
  type CapabilityPackWrite,
} from '@/lib/backend/cloud-api/capability-packs'
import {
  cancelManagedConnectorLogin,
  probeManagedConnector,
  readManagedConnectorLogin,
  startManagedConnectorLogin,
  type ConnectorLogin,
  type ConnectorProbe,
} from '@/lib/daemon/capability-connectors'
import {
  extractDeviceCode,
  extractLoginLinks,
  loginFieldsFor,
  normalizeLoginArgs,
  splitArgv,
} from '@/lib/capability-packs/login'
import { mergeWecomSkillPins, resolveWecomCapabilityPack } from '@/lib/capability-packs/wecom'
import { openExternalUrl } from '@/lib/utils'
import { useTeamPermissions } from '@/lib/team/team-permissions'
import { useTeamShareBrowserStore } from '@/stores/team-share-browser'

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

const LOGIN_POLL_MS = 1000
const LOGIN_WATCH_MS = 5 * 60 * 1000

function loginCopy(mode: CapabilityPackLoginMode): {
  hint: { key: string; fallback: string }
  action: { key: string; fallback: string }
} {
  switch (mode) {
    case 'browser':
      return {
        hint: {
          key: 'teamShare.packsLoginHintBrowser',
          fallback: 'Sign-in opens a browser on this machine. If it does not, use a link below. The credential stays in the CLI’s own file.',
        },
        action: { key: 'teamShare.packsLoginBrowser', fallback: 'Sign in with browser' },
      }
    case 'device_code':
      return {
        hint: {
          key: 'teamShare.packsLoginHintDevice',
          fallback: 'Open the link and enter the code shown below. The credential stays in the CLI’s own file.',
        },
        action: { key: 'teamShare.packsLoginDevice', fallback: 'Get a sign-in code' },
      }
    case 'token':
      return {
        hint: {
          key: 'teamShare.packsLoginHintToken',
          fallback: 'This CLI signs in with a token from an environment variable. Add it in the key vault, then check again.',
        },
        action: { key: 'teamShare.packsCheckAgain', fallback: 'Check again' },
      }
    default:
      return {
        hint: {
          key: 'teamShare.packsLoginHint',
          fallback: 'Scan the QR code. The credential stays in the CLI’s own file on this machine.',
        },
        action: { key: 'teamShare.packsLogin', fallback: 'Scan to sign in' },
      }
  }
}

/**
 * One login run on the local daemon. The process is killed when the card
 * unmounts or the user cancels: a browser login holds a local callback port,
 * so a forgotten one makes the next attempt fail.
 */
function useConnectorLogin(connector: CapabilityPackConnector, onFinished: () => void) {
  const [view, setView] = React.useState<ConnectorLogin | null>(null)
  const [starting, setStarting] = React.useState(false)
  const runningId = React.useRef<string | null>(null)
  const onFinishedRef = React.useRef(onFinished)
  onFinishedRef.current = onFinished

  React.useEffect(
    () => () => {
      const id = runningId.current
      runningId.current = null
      if (id) void cancelManagedConnectorLogin(id).catch(() => {})
    },
    [],
  )

  const start = React.useCallback(async () => {
    const previous = runningId.current
    runningId.current = null
    if (previous) await cancelManagedConnectorLogin(previous).catch(() => {})
    setStarting(true)
    setView(null)
    let id: string
    try {
      id = await startManagedConnectorLogin(connector)
    } catch (err) {
      setStarting(false)
      toast.error(err instanceof Error ? err.message : String(err))
      return
    }
    runningId.current = id
    setStarting(false)
    const started = Date.now()
    let last: ConnectorLogin | null = null
    try {
      while (runningId.current === id && Date.now() - started < LOGIN_WATCH_MS) {
        const next = await readManagedConnectorLogin(id)
        if (runningId.current !== id) return
        last = next
        setView(next)
        if (next.state === 'exited') break
        await new Promise((resolve) => setTimeout(resolve, LOGIN_POLL_MS))
      }
    } catch (err) {
      if (runningId.current === id) toast.error(err instanceof Error ? err.message : String(err))
    }
    if (runningId.current !== id) return
    runningId.current = null
    if (last?.state !== 'exited') {
      await cancelManagedConnectorLogin(id).catch(() => {})
      setView(null)
    } else if (last.exitCode === 0) {
      setView(null)
    }
    onFinishedRef.current()
  }, [connector])

  const cancel = React.useCallback(async () => {
    const id = runningId.current
    runningId.current = null
    setView(null)
    if (id) await cancelManagedConnectorLogin(id).catch(() => {})
  }, [])

  const running = starting || view?.state === 'running'
  return { view, running, start, cancel }
}

function LoginOutput({ view }: { view: ConnectorLogin }) {
  const { t } = useTranslation()
  const links = extractLoginLinks(view.output)
  const code = view.loginMode === 'device_code' ? extractDeviceCode(view.output) : null
  const failed = view.state === 'exited' && view.exitCode !== 0
  const showOutput = view.output.trim() && (view.loginMode !== 'qrcode' || failed)
  return (
    <div className="space-y-2">
      {code ? (
        <div className="flex items-center gap-2">
          <span className="text-[12px] text-muted-foreground">
            {t('teamShare.packsDeviceCode', 'Code')}
          </span>
          <span className="rounded-[4px] border border-border bg-paper px-2 py-0.5 font-mono text-[15px] font-semibold tracking-wider text-foreground">
            {code}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              void navigator.clipboard
                .writeText(code)
                .then(() => toast.success(t('teamShare.packsDeviceCodeCopied', 'Code copied')))
                .catch(() => {})
            }}
          >
            <Copy className="h-3.5 w-3.5" />
          </Button>
        </div>
      ) : null}
      {view.loginMode !== 'qrcode' && links.length ? (
        <ul className="space-y-1">
          {links.map((url) => (
            <li key={url} className="min-w-0">
              <button
                type="button"
                onClick={() => void openExternalUrl(url)}
                className="flex max-w-full items-center gap-1 text-left font-mono text-[11.5px] text-ink-2 underline decoration-border underline-offset-2 hover:text-foreground"
              >
                <ExternalLink className="h-3 w-3 shrink-0" />
                <span className="truncate">{url}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {failed ? (
        <p className="text-[12.5px] text-destructive">
          {view.exitCode === null
            ? t('teamShare.packsLoginStopped', 'Sign-in stopped before it finished.')
            : t('teamShare.packsLoginFailed', 'Sign-in exited with code {{code}}.', { code: view.exitCode })}
        </p>
      ) : null}
      {showOutput ? (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border-soft bg-background px-2.5 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground">
          {view.output.trim()}
        </pre>
      ) : null}
    </div>
  )
}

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
  const interactive = isInteractiveLoginMode(connector.loginMode)
  const [checking, setChecking] = React.useState(false)
  return (
    <div className="rounded-lg border border-border bg-paper p-3.5">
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
        <span className="shrink-0 text-[12px] text-ink-2">{t(label.key, label.fallback)}</span>
      </div>
      <div className="mt-2 text-[12px] text-muted-foreground">
        {t('teamShare.packsSource', 'Source npm · {{bin}} {{args}}', {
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
          <p className="text-[12.5px] text-muted-foreground">{t(copy.hint.key, copy.hint.fallback)}</p>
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
            {login.running ? (
              <Button type="button" variant="ghost" size="sm" onClick={() => void login.cancel()}>
                {t('common.cancel', 'Cancel')}
              </Button>
            ) : null}
          </div>
          {login.view?.qrPngBase64 && login.view.state === 'running' ? (
            <img
              alt={t('teamShare.packsQrCaption', 'Sign-in QR code')}
              src={`data:image/png;base64,${login.view.qrPngBase64}`}
              className="h-40 w-40 rounded-md border border-border bg-paper"
            />
          ) : null}
          {login.view ? <LoginOutput view={login.view} /> : null}
        </div>
      ) : null}
    </div>
  )
}

export function CapabilityPackDetail({ slug }: { slug: string }) {
  const { t } = useTranslation()
  const pack = useTeamShareBrowserStore((s) => s.packs.items.find((item) => item.slug === slug) ?? null)
  const install = useTeamShareBrowserStore((s) => s.installCapabilityPack)
  const uninstall = useTeamShareBrowserStore((s) => s.uninstallCapabilityPack)
  const remove = useTeamShareBrowserStore((s) => s.deleteCapabilityPack)
  const update = useTeamShareBrowserStore((s) => s.updateCapabilityPack)
  const skillRegistry = useTeamShareBrowserStore((s) => s.skillRegistry)
  const loadSection = useTeamShareBrowserStore((s) => s.loadSection)
  const { canManageTeam } = useTeamPermissions()
  const [probes, setProbes] = React.useState<Record<string, ConnectorProbe>>({})
  const [busy, setBusy] = React.useState(false)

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
    setProbes(next)
  }, [])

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
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <Package className="h-[17px] w-[17px]" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[11px] font-medium uppercase tracking-wide text-faint">
            {t('teamShare.packs', 'Capability packs')}
          </div>
          <div className="truncate text-[15px] font-bold text-foreground">{pack.displayName}</div>
        </div>
      </div>
      <div className="space-y-5 px-6 py-5">
        {pack.summary ? <p className="text-[13.5px] leading-relaxed text-ink-2">{pack.summary}</p> : null}
        <p className="text-[12.5px] text-muted-foreground">
          {t('teamShare.packsCredentialsStayLocal', 'Credentials stay with the external CLI. TeamClu does not upload them.')}
        </p>
        <section>
          <h2 className="mb-2 text-[12px] font-semibold text-foreground">
            {t('teamShare.packsSkills', 'Skills')}
          </h2>
          {pack.skills.length === 0 ? (
            <p className="text-[12.5px] text-muted-foreground">
              {t('teamShare.packsNoSkills', 'No registry skills are pinned yet.')}
            </p>
          ) : (
            <ul className="space-y-1">
              {pack.skills.map((skill) => (
                <li key={skill.slug} className="font-mono text-[12px] text-ink-2">
                  {skill.slug}
                  <span className="text-faint"> · v{skill.version}</span>
                </li>
              ))}
            </ul>
          )}
          {pack.slug === 'wecom' ? (
            <WecomMissing
              pinned={pack.skills}
              registry={skillRegistry}
              canManage={canManageTeam}
              onSync={(skills) => {
                void update(slug, { skills })
                  .then(() => toast.success(t('teamShare.packsSkillsSynced', 'Pinned the WeCom skills that are in the registry.')))
                  .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
              }}
            />
          ) : null}
          <p className="mt-2 text-[12px] text-muted-foreground">
            {t('teamShare.packsSkillInstallNote', 'Install uses the same team skill install as the skills list, onto this machine’s agent. Shared team agents are not installed for you.')}
          </p>
        </section>
        <section className="space-y-2">
          <h2 className="text-[12px] font-semibold text-foreground">
            {t('teamShare.packsConnectors', 'Connectors')}
          </h2>
          {pack.connectors.length === 0 ? (
            <p className="text-[12.5px] text-muted-foreground">
              {t('teamShare.packsEmptyConnectors', 'This pack has no CLI connector.')}
            </p>
          ) : (
            pack.connectors.map((connector) => (
              <ConnectorCard
                key={connector.key}
                connector={connector}
                probe={probes[connector.key] ?? null}
                onRefresh={() => refresh(pack.connectors)}
              />
            ))
          )}
        </section>
        <div className="flex flex-wrap gap-2">
          <Button type="button" onClick={() => void onInstall()} disabled={busy}>
            {busy
              ? t('teamShare.packsInstalling', 'Installing…')
              : needsInstall
                ? t('teamShare.packsInstall', 'Install for me')
                : t('teamShare.packsReinstall', 'Install again')}
          </Button>
          {pack.installed ? (
            <Button
              type="button"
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
          {canManageTeam ? (
            <Button
              type="button"
              variant="ghost"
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
      </div>
    </div>
  )
}

function WecomMissing({
  pinned,
  registry,
  canManage,
  onSync,
}: {
  pinned: { slug: string; version: number }[]
  registry: { slug: string; latestVersion: number | null }[]
  canManage: boolean
  onSync: (skills: { slug: string; version: number }[]) => void
}) {
  const { t } = useTranslation()
  const gaps = mergeWecomSkillPins(pinned, registry)
  if (gaps.missingFromRegistry.length === 0 && gaps.unpinnedSlugs.length === 0) return null
  return (
    <div className="mt-2 space-y-2">
      {gaps.missingFromRegistry.length > 0 ? (
        <p className="text-[12.5px] text-muted-foreground">
          {t('teamShare.packsMissingSkills', '{{count}} WeCom skills are not in the team registry yet: {{slugs}}', {
            count: gaps.missingFromRegistry.length,
            slugs: gaps.missingFromRegistry.join(', '),
          })}
        </p>
      ) : null}
      {gaps.unpinnedSlugs.length > 0 ? (
        <p className="text-[12.5px] text-muted-foreground">
          {t('teamShare.packsUnpinnedSkills', '{{count}} WeCom skills are in the registry but not pinned yet: {{slugs}}', {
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
  const create = useTeamShareBrowserStore((s) => s.createCapabilityPack)
  const clearDetail = useTeamShareBrowserStore((s) => s.clearDetail)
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
        className="space-y-4 px-6 py-5"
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
                  t('teamShare.packsMissingSkills', '{{count}} WeCom skills are not in the team registry yet: {{slugs}}', {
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
          <Button type="button" variant="ghost" onClick={() => clearDetail()}>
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
