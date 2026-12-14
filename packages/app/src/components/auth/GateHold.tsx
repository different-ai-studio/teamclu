import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useDaemonOnboardingStore, type OnboardingStep } from "@/stores/daemon-onboarding";

/** Steps that rebind or restart the local daemon — the slow part of a sign-in as a different account. */
const DAEMON_STEPS: ReadonlySet<OnboardingStep> = new Set<OnboardingStep>([
  "start-daemon",
  "init-daemon",
  "restart-daemon",
  "await-daemon",
]);

/**
 * What AuthGate renders while a gate is still loading.
 *
 * The static #skeleton (z-9999) covers this on cold start, and App hands off
 * from that skeleton to real content. This screen stays mounted underneath
 * anyway. main.tsx drops the skeleton after 20s from outside React, and that
 * removal does not re-render the gate. Returning nothing while the skeleton
 * was up left a blank window for the rest of a slow daemon check: the cover
 * came off, and the hold that should have been under it was never painted.
 *
 * After a sign-out the skeleton is already gone, and the same gates (session
 * restore, team bootstrap, the saved-team restore, which waits for the daemon
 * to be rebound and restarted for the new account) show this screen directly.
 */
export function GateHold() {
  const { t } = useTranslation();
  const step = useDaemonOnboardingStore((s) => s.step);
  const daemonBusy = step !== null && DAEMON_STEPS.has(step);
  return (
    <div
      className="flex h-svh w-full flex-col items-center justify-center gap-3 bg-background text-muted-foreground"
      data-tauri-drag-region
      role="status"
      aria-live="polite"
      data-testid="auth-gate-hold"
    >
      <Loader2 className="h-6 w-6 animate-spin" aria-hidden />
      <p className="text-sm">
        {daemonBusy
          ? t("auth.gateHold.daemon", "Starting this machine's service for this account…")
          : t("auth.gateHold.loading", "Opening your workspace…")}
      </p>
    </div>
  );
}
