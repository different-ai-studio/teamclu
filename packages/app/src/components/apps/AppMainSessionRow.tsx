import { usePanelActive } from './use-panel-target'
import { panelTarget } from '@/lib/apps/environment-request'
import * as React from 'react'
import { ChevronRight, Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { getBackend } from '@/lib/backend'
import type { AppMainSessionRow as MainSession, AppRow } from '@/lib/backend/types'
import { enableAppMainSession, openAppSession } from '@/lib/apps/app-session'
import { useAppsStore } from '@/stores/apps-store'

/**
 * The app's main session, on the control panel
 * (docs/specs/2026-11-29-app-agent-session-design.md §4.1).
 *
 * Off: what it is and a way to turn it on. On: a way into the session and a
 * way to turn it off. Turning it on makes a new session and asks the local
 * daemon to set up the main session's worktree, so it needs amuxd running.
 */
export function AppMainSessionRow({ app }: { app: AppRow }) {
  const { t } = useTranslation()
  const active = usePanelActive()
  const [main, setMain] = React.useState<MainSession | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const busyRef = React.useRef(false)

  const load = React.useCallback(async () => {
    try {
      setMain(await getBackend().apps.getAppMainSession(panelTarget(app)))
    } catch (e) {
      console.warn('[AppMainSessionRow] could not read the main session', e)
      setMain(null)
    } finally {
      setLoading(false)
    }
  }, [app])

  React.useEffect(() => {
    setLoading(true)
    void load()
  }, [load])

  const canEdit = !app.appEnvironmentId || app.canManageDeployment === true
  const enabled = main?.enabled === true

  const openMain = async () => {
    if (!main) return
    const setup = openAppSession(app, main.sessionId).catch(() => undefined)
    useAppsStore.getState().recordAppSession(app.id, main.sessionId)
    // Loaded when used: importing the UI store restores layout prefs.
    const { useUIStore } = await import('@/stores/ui')
    if (!active.current) return
    await useUIStore.getState().switchToSession(main.sessionId, { keepSidebarFilter: true })
    await setup
  }

  const turnOn = async () => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      const out = await enableAppMainSession(
        app,
        t('apps.mainSession.sessionTitle', '{{name}} · 主会话', { name: app.name }),
        main?.sessionId,
      )
      if (!active.current) return
      if (!out.ok) {
        toast.error(t('apps.mainSession.enableFailed', '没能开启主会话：{{message}}', { message: out.message }))
        return
      }
      toast.success(t('apps.mainSession.enabled', '主会话已开启，页面里的动作会交给 agent 处理'))
      await load()
    } catch (error) {
      if (active.current) toast.error(String(error))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const setServerActions = async (enabled: boolean) => {
    if (
      enabled &&
      !window.confirm(
        t(
          'apps.mainSession.serverActionsConfirm',
          '打开后，任何能让这个 App 的后端发请求的人（公开 App 就是任何人）都可以间接唤醒你的 agent，它要读的内容可能来自陌生人。agent 执行工具前不会再询问你，建议放在一台专用机器上。确定打开吗？',
        ),
      )
    ) {
      return
    }
    setBusy(true)
    try {
      setMain(await getBackend().apps.setAppServerActions(panelTarget(app), enabled))
    } catch (e) {
      if (active.current) toast.error(String(e))
    } finally {
      setBusy(false)
    }
  }

  const turnOff = async () => {
    setBusy(true)
    try {
      setMain(await getBackend().apps.disableAppMainSession(panelTarget(app)))
    } catch (e) {
      if (active.current) toast.error(String(e))
    } finally {
      setBusy(false)
    }
  }

  if (loading) {
    return (
      <div className="flex items-center px-1.5 py-2 text-muted-foreground">
        <Loader2 className="h-3 w-3 animate-spin" />
      </div>
    )
  }

  if (enabled) {
    return (
      <div data-testid="app-main-session-on">
        <button
          type="button"
          onClick={() => void openMain()}
          className="flex w-full items-center gap-2 rounded-[7px] px-1.5 py-2 text-left transition-colors hover:bg-panel focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <span className="min-w-0 text-[13px] text-foreground">
            {t('apps.mainSession.label', '主会话')}
            <span className="mt-0.5 block text-[11px] text-muted-foreground">
              {t('apps.mainSession.onHint', '访客在页面上的动作会进到这里，可以改代码，不能部署')}
            </span>
          </span>
          <span className="min-w-0 flex-1 truncate text-right text-[12px] text-muted-foreground">
            {t('apps.mainSession.on', '已开启')}
          </span>
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-faint" />
        </button>
        <label
          className="mt-1 flex items-start gap-2 px-1.5 py-1 text-[12px] text-foreground"
          data-testid="app-server-actions"
        >
          <input
            type="checkbox"
            className="mt-0.5"
            checked={main?.serverActionsEnabled === true}
            disabled={busy || !canEdit}
            onChange={(e) => void setServerActions(e.target.checked)}
          />
          <span className="min-w-0">
            {t('apps.mainSession.serverActions', '允许 App 后端投递动作')}
            <span className="mt-0.5 block text-[11px] text-muted-foreground">
              {t(
                'apps.mainSession.serverActionsHint',
                '访客不用登录平台，比如求职者上传简历后由后端触发评估',
              )}
            </span>
          </span>
        </label>
        <button
          type="button"
          disabled={busy || !canEdit}
          onClick={() => void turnOff()}
          className="mt-0.5 px-1.5 text-[11.5px] text-muted-foreground hover:text-ink-2 disabled:opacity-50"
        >
          {busy ? t('apps.mainSession.working', '处理中…') : t('apps.mainSession.turnOff', '关闭')}
        </button>
      </div>
    )
  }

  return (
    <div data-testid="app-main-session-off" className="px-1.5 py-1.5">
      <p className="text-[11.5px] leading-relaxed text-muted-foreground">
        {t(
          'apps.mainSession.offHint',
          '开启后，页面调用 teamclu.action() 发来的动作会交给你的 agent 处理。',
        )}
      </p>
      <button
        type="button"
        disabled={busy || !canEdit}
        onClick={() => void turnOn()}
        className="mt-1.5 inline-flex items-center gap-1.5 rounded-[7px] border border-border px-2.5 py-1 text-[12px] text-foreground transition-colors hover:bg-panel disabled:opacity-50"
      >
        {busy && <Loader2 className="h-3 w-3 animate-spin" />}
        {main && !main.enabled
          ? t('apps.mainSession.turnOnAgain', '重新开启')
          : t('apps.mainSession.turnOn', '开启主会话')}
      </button>
    </div>
  )
}
