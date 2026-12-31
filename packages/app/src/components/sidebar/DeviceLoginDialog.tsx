import * as React from "react"
import { useTranslation } from "react-i18next"
import { QRCodeSVG } from "qrcode.react"
import { CheckCircle2, Loader2, Smartphone } from "lucide-react"

import { getBackend } from "@/lib/backend"
import type { DeviceLoginState, DeviceLoginTicket } from "@/lib/backend/types"
import { getEffectiveServerConfigSync, normalizeCloudApiUrl } from "@/lib/config/server-config"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"

/** How often the open dialog asks where the login stands. */
export const DEVICE_LOGIN_POLL_MS = 1500

/**
 * Ensures the QR payload carries the desktop's active Cloud API base URL as a
 * `server` query parameter, compatible with both `https://<origin>/device-login?code=…`
 * and `teamclu://device-login?code=…`.
 */
export function buildDeviceLoginQrValue(rawQr: string, cloudApiUrl?: string | null): string {
  const server = normalizeCloudApiUrl(cloudApiUrl ?? "")
  if (!server) return rawQr
  try {
    const parsed = new URL(rawQr)
    parsed.searchParams.set("server", server)
    return parsed.toString()
  } catch {
    return rawQr
  }
}

/**
 * What the dialog shows. `expired` also covers a login the server no longer
 * knows (404), which is how a superseded or swept login reads.
 */
export type DeviceLoginView =
  | { kind: "loading" }
  | { kind: "qr"; ticket: DeviceLoginTicket }
  | { kind: "confirm"; ticket: DeviceLoginTicket; deviceLabel: string | null }
  | { kind: "approved"; deviceLabel: string | null }
  | { kind: "done"; deviceLabel: string | null }
  | { kind: "denied"; mismatch?: boolean }
  | { kind: "expired" }
  | { kind: "error"; message: string }

/** The view after a status poll. Pure, so the transitions are testable. */
export function nextDeviceLoginView(
  view: DeviceLoginView,
  ticket: DeviceLoginTicket,
  state: DeviceLoginState,
): DeviceLoginView {
  switch (state.status) {
    case "pending":
      return view.kind === "qr" ? view : { kind: "qr", ticket }
    case "claimed":
      // Keep the same object while waiting, so the poll does not re-render
      // the number being typed.
      return view.kind === "confirm" ? view : { kind: "confirm", ticket, deviceLabel: state.deviceLabel }
    case "approved":
      return { kind: "approved", deviceLabel: state.deviceLabel }
    case "consumed":
      return { kind: "done", deviceLabel: state.deviceLabel }
    case "denied":
      return { kind: "denied" }
    case "expired":
      return { kind: "expired" }
  }
}

function isLive(view: DeviceLoginView): view is Extract<DeviceLoginView, { kind: "qr" | "confirm" | "approved" }> {
  return view.kind === "qr" || view.kind === "confirm" || view.kind === "approved"
}

function isNotFound(error: unknown): boolean {
  const e = error as { status?: number; statusCode?: number; category?: string } | null
  return e?.status === 404 || e?.statusCode === 404 || e?.category === "NotFound"
}

/**
 * "Sign in on your phone": shows a QR code the TeamClu mobile app scans, then
 * asks this desktop to confirm the phone that scanned it (#2322). The QR code
 * alone never signs anyone in.
 */
export function DeviceLoginDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation()
  const [view, setView] = React.useState<DeviceLoginView>({ kind: "loading" })
  const [busy, setBusy] = React.useState(false)
  // The 2-digit number the phone shows after it scans; approving needs it, so
  // the desktop approves that phone and not one that raced it to the code.
  const [matchInput, setMatchInput] = React.useState("")
  const ticketRef = React.useRef<DeviceLoginTicket | null>(null)
  // Bumped on every new QR code, so a poll answered for an old one is dropped.
  const generation = React.useRef(0)

  const start = React.useCallback(async () => {
    const gen = ++generation.current
    ticketRef.current = null
    setMatchInput("")
    setView({ kind: "loading" })
    try {
      const ticket = await getBackend().auth.startDeviceLogin()
      if (gen !== generation.current) return
      ticketRef.current = ticket
      setView({ kind: "qr", ticket })
    } catch (error) {
      if (gen !== generation.current) return
      setView({ kind: "error", message: error instanceof Error ? error.message : String(error) })
    }
  }, [])

  React.useEffect(() => {
    if (open) {
      void start()
    } else {
      generation.current++
      ticketRef.current = null
    }
  }, [open, start])

  const live = isLive(view)
  React.useEffect(() => {
    if (!open || !live) return
    const gen = generation.current
    const timer = window.setInterval(() => {
      const ticket = ticketRef.current
      if (!ticket) return
      getBackend()
        .auth.getDeviceLogin(ticket.id)
        .then((state) => {
          if (gen !== generation.current) return
          setView((current) => (isLive(current) ? nextDeviceLoginView(current, ticket, state) : current))
        })
        .catch((error) => {
          if (gen !== generation.current || !isNotFound(error)) return
          setView({ kind: "expired" })
        })
    }, DEVICE_LOGIN_POLL_MS)
    return () => window.clearInterval(timer)
  }, [open, live])

  const decide = async (approve: boolean) => {
    const ticket = ticketRef.current
    if (!ticket) return
    setBusy(true)
    try {
      const out = await getBackend().auth.decideDeviceLogin(ticket.id, approve, approve ? matchInput : undefined)
      if (out.mismatch) {
        setView({ kind: "denied", mismatch: true })
      } else {
        setView(approve ? { kind: "approved", deviceLabel: view.kind === "confirm" ? view.deviceLabel : null } : { kind: "denied" })
      }
    } catch (error) {
      setView(isNotFound(error) ? { kind: "expired" } : { kind: "error", message: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }

  const device = (label: string | null) => label || t("deviceLogin.unknownDevice", "手机")

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[360px]" data-testid="device-login-dialog">
        <DialogHeader>
          <DialogTitle>{t("deviceLogin.title", "在手机上登录")}</DialogTitle>
          <DialogDescription>
            {t("deviceLogin.description", "用手机 App 登录页的「扫码登录」扫描二维码，登录当前账号。")}
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-[220px] flex-col items-center justify-center gap-3 text-center">
          {view.kind === "loading" ? <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /> : null}

          {view.kind === "qr" ? (
            <>
              <div className="rounded-xl border border-border bg-white p-3" data-testid="device-login-qr">
                <QRCodeSVG
                  value={buildDeviceLoginQrValue(view.ticket.qr, getEffectiveServerConfigSync().cloudApiUrl)}
                  size={176}
                />
              </div>
              <p className="text-[12px] text-muted-foreground">
                {t("deviceLogin.qrHint", "二维码 2 分钟内有效，扫码后需在这里确认。")}
              </p>
            </>
          ) : null}

          {view.kind === "confirm" ? (
            <>
              <Smartphone className="h-8 w-8 text-muted-foreground" />
              <p className="text-[14px] font-medium text-foreground">
                {t("deviceLogin.confirmTitle", "{{device}} 请求登录你的账号", { device: device(view.deviceLabel) })}
              </p>
              <p className="text-[12px] text-muted-foreground">
                {t("deviceLogin.matchHint", "输入手机上显示的两位数字。手机上没有数字，就不是你在扫码，请拒绝。")}
              </p>
              <Input
                value={matchInput}
                onChange={(e) => setMatchInput(e.target.value.replace(/[^0-9]/g, "").slice(0, 2))}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && /^[0-9]{2}$/.test(matchInput) && !busy) void decide(true)
                }}
                inputMode="numeric"
                autoComplete="off"
                autoFocus
                maxLength={2}
                aria-label={t("deviceLogin.matchLabel", "手机上的数字")}
                data-testid="device-login-match"
                className="h-12 w-24 text-center font-mono text-2xl tracking-[0.3em]"
              />
              <div className="mt-1 flex gap-2">
                <Button variant="outline" disabled={busy} onClick={() => void decide(false)}>
                  {t("deviceLogin.deny", "拒绝")}
                </Button>
                <Button
                  disabled={busy || !/^[0-9]{2}$/.test(matchInput)}
                  onClick={() => void decide(true)}
                  data-testid="device-login-approve"
                >
                  {t("deviceLogin.approve", "确认登录")}
                </Button>
              </div>
            </>
          ) : null}

          {view.kind === "approved" ? (
            <>
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
              <p className="text-[13px] text-muted-foreground">
                {t("deviceLogin.approved", "已确认，正在 {{device}} 上登录…", { device: device(view.deviceLabel) })}
              </p>
            </>
          ) : null}

          {view.kind === "done" ? (
            <>
              <CheckCircle2 className="h-8 w-8 text-emerald-600" />
              <p className="text-[14px] font-medium text-foreground">
                {t("deviceLogin.done", "已在 {{device}} 上登录", { device: device(view.deviceLabel) })}
              </p>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                {t("common.done", "完成")}
              </Button>
            </>
          ) : null}

          {view.kind === "denied" || view.kind === "expired" || view.kind === "error" ? (
            <>
              <p className="text-[13px] text-muted-foreground">
                {view.kind === "denied"
                  ? view.mismatch
                    ? t("deviceLogin.mismatch", "数字不对，这次登录已取消。请重新生成二维码再扫。")
                    : t("deviceLogin.denied", "已拒绝这次登录。")
                  : view.kind === "expired"
                    ? t("deviceLogin.expired", "二维码已过期。")
                    : t("deviceLogin.error", "出错了：{{message}}", { message: view.message })}
              </p>
              <Button variant="outline" onClick={() => void start()}>
                {t("deviceLogin.refresh", "重新生成二维码")}
              </Button>
            </>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  )
}
