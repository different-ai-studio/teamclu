import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { onOpenUrl, getCurrent } from "@tauri-apps/plugin-deep-link";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useAuthStore } from "@/stores/auth-store";
import { isTauri } from "@/lib/utils";
import { whenDocumentFocused } from "@/lib/team/invite-link-confirmation";
import { setCloudApiUrlOverride } from "@/lib/config/server-config";
import {
  LoginLinkHttpError,
  parseLoginLink,
  previewLoginHandoff,
  resolveLoginLinkOrigin,
  type LoginHandoffPreview,
} from "@/lib/auth/login-link";
import {
  requestLoginLinkConfirmation,
  useLoginLinkConfirmation,
} from "@/lib/auth/login-link-confirmation";

// Deduplicate cold-start URLs across remounts in the same app run.
const handledLoginUrls = new Set<string>();

export function resetHandledLoginUrlsForTests(): void {
  handledLoginUrls.clear();
}

export function LoginLinkConfirmDialog() {
  const { t } = useTranslation();
  const requested = useLoginLinkConfirmation((s) => s.requested);
  const dismiss = useLoginLinkConfirmation((s) => s.dismiss);
  const session = useAuthStore((s) => s.session);
  const signInWithHandoffCode = useAuthStore((s) => s.signInWithHandoffCode);

  const [preview, setPreview] = useState<LoginHandoffPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Listen for OS-delivered `teamclu://login?code=...` deep links outside
  // AuthGate so both signed-out cold launches and already-signed-in account
  // switches go through SEC-3 confirmation.
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let cancelFocusWait: (() => void) | undefined;

    function handle(urls: string[]) {
      for (const raw of urls) {
        const link = parseLoginLink(raw, { deeplinkOnly: true });
        if (!link) continue;
        if (handledLoginUrls.has(raw)) continue;
        handledLoginUrls.add(raw);
        cancelFocusWait?.();
        cancelFocusWait = whenDocumentFocused(() => requestLoginLinkConfirmation(link));
      }
    }

    getCurrent()
      .then((urls) => {
        if (urls) handle(urls);
      })
      .catch((err) => {
        console.warn("[login-link] getCurrent failed", err);
      });

    onOpenUrl(handle)
      .then((u) => {
        unlisten = u;
      })
      .catch((err) => {
        console.warn("[login-link] onOpenUrl failed", err);
      });

    return () => {
      unlisten?.();
      cancelFocusWait?.();
    };
  }, []);

  const open = requested !== null;
  const origin = requested ? resolveLoginLinkOrigin(requested.cloudApiUrl) : null;

  const formatError = useCallback(
    (code: string | null | undefined, fallback: string) => {
      switch (code) {
        case "handoff_expired":
          return t("loginLink.expired", "This login link has expired. Generate a new one and try again.");
        case "handoff_used":
          return t("loginLink.used", "This login link has already been used. Generate a new one.");
        case "handoff_invalid":
          return t("loginLink.invalid", "This login link is invalid.");
        case "org_not_connected":
          return t("loginLink.orgNotConnected", "This organization has not enabled TeamClu yet. Ask an organization admin to open it first.");
        default:
          return fallback;
      }
    },
    [t],
  );

  useEffect(() => {
    if (!requested || !origin) {
      setPreview(null);
      setError(
        requested && !origin
          ? t("loginLink.noServer", "Cloud API URL is not configured.")
          : null,
      );
      return;
    }
    let cancelled = false;
    setPreview(null);
    setError(null);
    void previewLoginHandoff(origin, requested.code)
      .then((data) => {
        if (!cancelled) setPreview(data);
      })
      .catch((err) => {
        if (cancelled) return;
        const code = err instanceof LoginLinkHttpError ? err.code : null;
        setError(formatError(code, t("loginLink.previewFailed", "Could not verify this login link.")));
      });
    return () => {
      cancelled = true;
    };
  }, [requested, origin, t, formatError]);

  const onAccept = async () => {
    if (!requested) return;
    setBusy(true);
    setError(null);
    try {
      if (requested.cloudApiUrl) {
        setCloudApiUrlOverride(requested.cloudApiUrl);
      }
      const result = await signInWithHandoffCode(requested.code);
      if (result.ok) {
        dismiss();
      } else {
        setError(
          formatError(result.code, result.message || t("loginLink.redeemFailed", "Could not sign in with this link.")),
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const currentAccount = session?.user?.email || session?.user?.id || "";

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !busy && dismiss()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("loginLink.title", "Sign in to TeamClu?")}</DialogTitle>
          <DialogDescription>
            {t(
              "loginLink.description",
              "Confirm that you opened this login link yourself before signing in.",
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-2 text-sm">
          {preview && (
            <div className="rounded-[10px] border border-border bg-panel/60 px-3 py-2.5 space-y-1">
              <div className="text-[13px] font-medium text-foreground">
                {preview.orgName || t("loginLink.unknownOrg", "Organization")}
              </div>
              {preview.displayName && (
                <div className="text-[12px] text-muted-foreground">{preview.displayName}</div>
              )}
              {preview.willProvisionOrg && (
                <div className="text-[12px] text-ink-2">
                  {t(
                    "loginLink.willProvisionOrg",
                    "First sign-in will create a TeamClu workspace for this organization.",
                  )}
                </div>
              )}
            </div>
          )}

          {session && !error && (
            <div className="rounded-[8px] border border-border bg-background px-3 py-2 text-[12px] text-muted-foreground">
              {t(
                "loginLink.switchWarning",
                "You are currently signed in ({{account}}). Confirming will sign out and switch to this account.",
                { account: currentAccount },
              )}
            </div>
          )}

          {error && <div className="text-[12px] text-destructive">{error}</div>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={dismiss} disabled={busy}>
            {t("loginLink.cancel", "Cancel")}
          </Button>
          <Button
            onClick={() => void onAccept()}
            disabled={busy || !preview || !!error}
            className="bg-coral text-coral-foreground"
          >
            {busy
              ? t("loginLink.signingIn", "Signing in…")
              : session
                ? t("loginLink.switchAndSignIn", "Switch account")
                : t("loginLink.accept", "Sign in")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
