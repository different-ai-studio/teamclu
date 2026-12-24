import * as React from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { getBackend } from "@/lib/backend"
import { setStepUpHandler } from "@/lib/backend/cloud-api/http"
import type { StepUpChallenge } from "@/lib/backend/types"

/**
 * A session signed in with WeCom must re-verify the account mailbox before
 * changing owner/admin roles or the organization's WeCom connection. The Cloud
 * API answers 403 `step_up_required`; the client calls the handler registered
 * here, which asks for an email code and retries the request once verified.
 */
export function StepUpDialog() {
  const { t } = useTranslation()
  const [pending, setPending] = React.useState<((verified: boolean) => void) | null>(null)
  const [challenge, setChallenge] = React.useState<StepUpChallenge | null>(null)
  const [code, setCode] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const inFlight = React.useRef<Promise<boolean> | null>(null)

  React.useEffect(() => {
    setStepUpHandler(() => {
      // Concurrent privileged requests share one prompt.
      inFlight.current ??= new Promise<boolean>((resolve) => {
        setChallenge(null)
        setCode("")
        setError(null)
        setPending(() => resolve)
      }).finally(() => { inFlight.current = null })
      return inFlight.current
    })
    return () => setStepUpHandler(null)
  }, [])

  const finish = (verified: boolean) => {
    pending?.(verified)
    setPending(null)
    setChallenge(null)
    setCode("")
    setError(null)
  }

  // Read lazily: the backend is configured after the app shell mounts.
  const stepUpApi = () => getBackend().auth.stepUp
  const failed = t("auth.stepUp.error", "Could not verify. Check the code and try again.")

  const send = async () => {
    const stepUp = stepUpApi()
    if (!stepUp) return finish(false)
    setBusy(true)
    setError(null)
    try {
      setChallenge(await stepUp.sendCode())
    } catch {
      setError(t("auth.stepUp.sendError", "Could not send a code. Wait a minute and try again."))
    } finally {
      setBusy(false)
    }
  }

  const verify = async (event: React.FormEvent) => {
    event.preventDefault()
    const stepUp = stepUpApi()
    if (!stepUp || !challenge || !/^\d{6}$/.test(code)) return
    setBusy(true)
    setError(null)
    try {
      await stepUp.verify({ flowId: challenge.flowId, challengeId: challenge.challengeId, code })
      finish(true)
    } catch {
      setError(failed)
    } finally {
      setBusy(false)
    }
  }

  if (!pending) return null
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) finish(false) }}>
      <DialogContent className="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle>{t("auth.stepUp.title", "Verify your email")}</DialogTitle>
          <DialogDescription>
            {t(
              "auth.stepUp.description",
              "You signed in with WeCom. Verify your email before changing owner or admin roles or the organization's WeCom connection.",
            )}
          </DialogDescription>
        </DialogHeader>
        {challenge ? (
          <form className="space-y-3" onSubmit={verify}>
            <label className="block space-y-1 text-[12px] text-ink-2" htmlFor="step-up-code">
              {t("auth.stepUp.code", "Verification code sent to {{email}}", { email: challenge.maskedEmail })}
              <Input id="step-up-code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus
                value={code} disabled={busy} onChange={(event) => setCode(event.target.value)} />
            </label>
            {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => finish(false)}>
                {t("common.cancel", "Cancel")}
              </Button>
              <Button type="submit" disabled={busy || !/^\d{6}$/.test(code)}>
                {t("auth.stepUp.verify", "Verify and continue")}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <>
            {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => finish(false)}>
                {t("common.cancel", "Cancel")}
              </Button>
              <Button type="button" disabled={busy} onClick={() => void send()}>
                {t("auth.stepUp.send", "Send code")}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
