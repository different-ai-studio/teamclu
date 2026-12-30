import * as React from "react"
import { ExternalLink, RefreshCw, ShieldCheck } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useAppsStore } from "@/stores/apps-store"
import { useUIStore } from "@/stores/ui"
import {
  dispatchDynamicUIActionToSession,
  formatDynamicUIActionMessage,
} from "@/lib/dynamic-ui/action-bridge"
import { getBackend } from "@/lib/backend/provider"

export type AppSidePanelTarget = NonNullable<ReturnType<typeof useUIStore.getState>["appSidePanel"]>

function randomNonce(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "")
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
}

function resolveViewPath(
  viewId: string,
  params?: Record<string, string | number | boolean>,
): string {
  const search = new URLSearchParams()
  search.set("embed", "1")
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) search.set(k, String(v))
    }
  }
  const cleanView = viewId.replace(/^\/+/, "")
  return `/views/${cleanView}?${search.toString()}`
}

/**
 * Single-instance right-hand App Side Panel (#2816).
 *
 * Keeps the chat thread 100% iframe-free: clicking a native `AppEntryCard` in
 * chat opens at most ONE self-built app view here in the session's right-hand
 * drawer, authenticates the *viewer* with a short-lived `embedToken` (no
 * cross-site SameSite=Lax cookie dependency), and relays `teamclu.panel`
 * actions (`sendToChat` / `close`) back to the active chat session.
 */
export function AppSidePanel({ target }: { target: AppSidePanelTarget }) {
  const apps = useAppsStore((s) => s.items)
  const closeAppSidePanel = useUIStore((s) => s.closeAppSidePanel)
  const iframeRef = React.useRef<HTMLIFrameElement | null>(null)
  const [reloadKey, setReloadKey] = React.useState(0)
  const [embedToken, setEmbedToken] = React.useState<string | null>(null)
  const [panelStatus, setPanelStatus] = React.useState<"loading" | "ready" | "fallback">("loading")
  const [lastActionSent, setLastActionSent] = React.useState<string | null>(null)

  const nonce = React.useMemo(
    () => randomNonce(),
    [target.appSlug, target.viewId, reloadKey],
  )

  const matchedApp = React.useMemo(
    () =>
      apps.find(
        (a) =>
          a.slug === target.appSlug ||
          a.id === target.appSlug ||
          a.name.toLowerCase() === target.appSlug.toLowerCase(),
      ) ?? null,
    [apps, target.appSlug],
  )

  const baseUrl = React.useMemo(() => {
    if (target.resolvedUrl) return target.resolvedUrl
    const raw =
      (matchedApp && "publicUrl" in matchedApp ? matchedApp.publicUrl : undefined) ||
      (matchedApp && "fcEndpoint" in matchedApp ? matchedApp.fcEndpoint : undefined) ||
      ""
    if (!raw) return ""
    try {
      const u = new URL(raw)
      return u.origin
    } catch {
      return ""
    }
  }, [matchedApp, target.resolvedUrl])

  const iframeSrc = React.useMemo(() => {
    if (target.resolvedUrl) {
      if (target.resolvedUrl.startsWith("data:") || target.resolvedUrl.startsWith("blob:")) {
        return target.resolvedUrl
      }
      const u = new URL(target.resolvedUrl, window.location.origin)
      u.hash = `tc_nonce=${encodeURIComponent(nonce)}`
      return u.toString()
    }
    if (!baseUrl) return ""
    const path = resolveViewPath(target.viewId, target.params)
    return `${baseUrl}${path}#tc_nonce=${encodeURIComponent(nonce)}`
  }, [baseUrl, nonce, target.params, target.resolvedUrl, target.viewId])

  const expectedOrigin = React.useMemo(() => {
    if (!iframeSrc || iframeSrc.startsWith("data:") || iframeSrc.startsWith("blob:")) return null
    try {
      return new URL(iframeSrc).origin
    } catch {
      return null
    }
  }, [iframeSrc])

  // Mint short-lived viewer-scoped embed token when backed by a deployed team app
  React.useEffect(() => {
    let cancelled = false
    setEmbedToken(null)
    if (!matchedApp) {
      setPanelStatus(iframeSrc ? "ready" : "fallback")
      return
    }
    setPanelStatus("loading")
    const backend = getBackend()
    const mintFn = (backend.apps as unknown as {
      createViewEmbedToken?: (
        appId: string,
        viewId: string,
      ) => Promise<{ token: string; expiresAt: string }>
    })?.createViewEmbedToken
    if (typeof mintFn === "function") {
      void mintFn(matchedApp.id, target.viewId)
        .then((res) => {
          if (!cancelled) {
            setEmbedToken(res.token)
            setPanelStatus("ready")
          }
        })
        .catch(() => {
          if (!cancelled) setPanelStatus("ready")
        })
    } else {
      setPanelStatus("ready")
    }
    return () => {
      cancelled = true
    }
  }, [matchedApp, target.viewId, iframeSrc, reloadKey])

  const postInitToFrame = React.useCallback(() => {
    const win = iframeRef.current?.contentWindow
    if (!win) return
    const theme = document.documentElement.classList.contains("dark") ? "dark" : "light"
    win.postMessage(
      {
        __teamcluPanel: 1,
        nonce,
        type: "init",
        payload: {
          params: target.params ?? {},
          theme,
          locale: document.documentElement.lang || "zh-CN",
          sessionId: target.sessionId ?? null,
          embedToken,
        },
      },
      expectedOrigin ?? "*",
    )
  }, [embedToken, expectedOrigin, nonce, target.params, target.sessionId])

  // Listen to `/__teamclu/sdk.js` `teamclu.panel` postMessage bridge
  React.useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const frameWin = iframeRef.current?.contentWindow
      if (!frameWin || ev.source !== frameWin) return
      if (expectedOrigin && ev.origin && ev.origin !== expectedOrigin) return
      const msg = ev.data
      if (!msg || typeof msg !== "object" || msg.__teamcluPanel !== 1) return
      if (msg.nonce !== nonce) return

      if (msg.type === "ready") {
        postInitToFrame()
        return
      }
      if (msg.type === "close") {
        closeAppSidePanel()
        return
      }
      if (msg.type === "sendToChat") {
        const action = String(msg.payload?.action || "action")
        const data =
          msg.payload?.data && typeof msg.payload.data === "object"
            ? (msg.payload.data as Record<string, unknown>)
            : {}
        const text = formatDynamicUIActionMessage({
          source: "app_panel",
          action,
          appSlug: target.appSlug,
          viewId: target.viewId,
          cardId: target.cardId,
          payload: data,
        })
        setLastActionSent(action)
        void dispatchDynamicUIActionToSession(target.sessionId, text)
      }
    }

    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [
    closeAppSidePanel,
    expectedOrigin,
    nonce,
    postInitToFrame,
    target.appSlug,
    target.cardId,
    target.sessionId,
    target.viewId,
  ])

  const openUrl = iframeSrc && !iframeSrc.startsWith("data:") ? iframeSrc.split("#")[0] : ""

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background"
      data-testid="app-side-panel"
      data-app-slug={target.appSlug}
      data-view-id={target.viewId}
    >
      {/* Toolbar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <span className="truncate font-mono text-[11px] text-muted-foreground">
            {target.appSlug}/{target.viewId}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            title="刷新应用视图"
            onClick={() => setReloadKey((k) => k + 1)}
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
          {openUrl ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              title="在独立窗口打开"
              onClick={() => window.open(openUrl, "_blank", "noopener,noreferrer")}
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </Button>
          ) : null}
        </div>
      </div>

      {/* Main single-instance app surface */}
      <div className="relative min-h-0 flex-1">
        {iframeSrc ? (
          <iframe
            key={`${iframeSrc}-${reloadKey}`}
            ref={iframeRef}
            src={iframeSrc}
            title={target.title || `${target.appSlug}/${target.viewId}`}
            sandbox="allow-scripts allow-forms allow-same-origin"
            onLoad={postInitToFrame}
            className="h-full w-full border-0 bg-paper"
            data-testid="app-side-panel-frame"
          />
        ) : (
          <div className="flex h-full flex-col justify-between p-4 text-[12.5px]">
            <div className="space-y-2.5">
              <div className="text-[14px] font-semibold text-foreground">
                {target.title || `${target.appSlug} · ${target.viewId}`}
              </div>
              <p className="text-muted-foreground">
                {panelStatus === "loading"
                  ? "正在校验应用访问权限..."
                  : "当前团队尚未部署该自建应用公网地址，可直接在下方查看传入参数或回传动作给左侧会话。"}
              </p>
              {target.params && Object.keys(target.params).length > 0 ? (
                <pre className="overflow-x-auto rounded-md border border-border bg-panel/60 p-2.5 font-mono text-[11px] text-foreground">
                  {JSON.stringify(target.params, null, 2)}
                </pre>
              ) : null}
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-border-soft pt-3">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={closeAppSidePanel}
              >
                关闭侧栏
              </Button>
              <Button
                type="button"
                size="sm"
                className="bg-coral text-white hover:bg-coral/90"
                data-testid="app-side-panel-send-action-btn"
                onClick={() => {
                  const text = formatDynamicUIActionMessage({
                    source: "app_panel",
                    action: "panel_confirm",
                    appSlug: target.appSlug,
                    viewId: target.viewId,
                    cardId: target.cardId,
                    payload: target.params ?? {},
                  })
                  setLastActionSent("panel_confirm")
                  void dispatchDynamicUIActionToSession(target.sessionId, text)
                }}
              >
                回传操作至当前会话
              </Button>
            </div>
          </div>
        )}
      </div>

      {lastActionSent ? (
        <div
          className="shrink-0 border-t border-border-soft bg-panel/50 px-3 py-1.5 font-mono text-[11px] text-muted-foreground"
          data-testid="app-side-panel-action-status"
        >
          已回传动作: {lastActionSent}
        </div>
      ) : null}
    </div>
  )
}
