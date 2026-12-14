import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { getBackend } from "@/lib/backend"
import type { AuthBackend, WecomAccountLinkStatus } from "@/lib/backend/types"
import { openExternalUrl } from "@/lib/utils"
import { useAuthStore } from "@/stores/auth-store"
import { SettingCard } from "./shared"

type Management = NonNullable<AuthBackend["wecomLink"]>

function isWecomAuthorizationUrl(value: string) {
  try {
    const url = new URL(value)
    return url.origin === "https://login.work.weixin.qq.com" && url.pathname === "/wwlogin/sso/login"
  } catch {
    return false
  }
}

export function WecomAccountLinkCard() {
  const accountId = useAuthStore((s) => s.session?.user.id)
  return accountId ? <AccountWecomSettings key={accountId} /> : null
}

function AccountWecomSettings() {
  const { t } = useTranslation()
  const [status, setStatus] = useState<WecomAccountLinkStatus | null>(null)
  const [challenge, setChallenge] = useState<Awaited<ReturnType<Management["sendUnlinkCode"]>> | null>(null)
  const [code, setCode] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [waitingForScan, setWaitingForScan] = useState(false)

  const loadStatus = useCallback(async () => {
    const service = getBackend().auth.wecomLink
    if (!service) return null
    return service.status()
  }, [])

  useEffect(() => {
    let active = true
    const refresh = () => {
      void loadStatus().then((next) => {
        if (!active) return
        setStatus(next)
        if (next?.binding) setWaitingForScan(false)
      }).catch(() => {
        // Older servers omit this endpoint. Keep a previously read status on
        // transient errors, and leave the entry hidden when unavailable.
      })
    }
    refresh()
    window.addEventListener("focus", refresh)
    return () => {
      active = false
      window.removeEventListener("focus", refresh)
    }
  }, [loadStatus])

  if (!status?.enabled) return null
  const binding = status.binding
  const ownerRestricted = !binding && status.restriction === "owner"

  async function run(action: (service: Management) => Promise<void>) {
    const service = getBackend().auth.wecomLink
    if (!service) return
    setBusy(true)
    setError(false)
    try {
      await action(service)
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingCard>
      <div className="space-y-3">
        <h3 className="flex items-center gap-2 text-[13px] font-medium">
          <Link2 className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          {t("settings.general.wecomAccount.title", "Third-party sign-in")}
        </h3>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[13px] font-medium">{t("settings.general.wecomAccount.provider", "WeCom")}</p>
            <p className="truncate text-xs text-muted-foreground" role="status">
              {binding
                ? [binding.companyName, binding.maskedMemberId, new Date(binding.linkedAt).toLocaleDateString()].filter(Boolean).join(" · ")
                : ownerRestricted
                  ? t("settings.general.wecomAccount.ownerRestricted", "Organization owners can't link WeCom. Admins and members can.")
                  : waitingForScan
                  ? t("settings.general.wecomAccount.waiting", "Scan in WeCom and finish linking in your browser.")
                  : t("settings.general.wecomAccount.unlinked", "Not linked")}
            </p>
          </div>
          {binding ? (
            <Button type="button" size="sm" variant="outline" disabled={busy || Boolean(challenge)}
              onClick={() => void run(async (service) => setChallenge(await service.sendUnlinkCode()))}>
              {t("settings.general.wecomAccount.unlink", "Unlink")}
            </Button>
          ) : ownerRestricted ? null : (
            <Button type="button" size="sm" variant="outline" disabled={busy}
              onClick={() => void run(async (service) => {
                const { url } = await service.authorize()
                if (!isWecomAuthorizationUrl(url)) throw new Error("Invalid WeCom authorization URL")
                await openExternalUrl(url)
                setWaitingForScan(true)
              })}>
              {t("settings.general.wecomAccount.link", "Link WeCom")}
            </Button>
          )}
        </div>
        {challenge && binding && (
          <form className="space-y-2" onSubmit={(event) => {
            event.preventDefault()
            if (!/^\d{6}$/.test(code)) return
            void run(async (service) => {
              await service.unlink({ flowId: challenge.flowId, challengeId: challenge.challengeId, code })
              setChallenge(null)
              setCode("")
              setWaitingForScan(false)
              setStatus({ enabled: true, binding: null })
            })
          }}>
            <label className="block space-y-1 text-[12px] text-ink-2" htmlFor="wecom-unlink-code">
              {t("settings.general.wecomAccount.code", "Verification code for {{email}}", { email: challenge.maskedEmail })}
              <Input id="wecom-unlink-code" inputMode="numeric" autoComplete="one-time-code" maxLength={6}
                value={code} disabled={busy} onChange={(event) => setCode(event.target.value)} />
            </label>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" size="sm" disabled={busy || !/^\d{6}$/.test(code)}>
                {t("settings.general.wecomAccount.confirmUnlink", "Confirm unlink")}
              </Button>
              <Button type="button" size="sm" variant="ghost" disabled={busy}
                onClick={() => { setChallenge(null); setCode(""); setError(false) }}>
                {t("common.cancel", "Cancel")}
              </Button>
            </div>
          </form>
        )}
        {error && <p role="alert" className="text-xs text-destructive">
          {t("settings.general.wecomAccount.error", "Could not update WeCom linking. Try again.")}
        </p>}
      </div>
    </SettingCard>
  )
}
