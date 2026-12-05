import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Button } from "@/components/ui/button";
import { appLogoUrl } from "@/lib/config/app-logo-url";
import { appDisplayName } from "@/lib/config/build-config";
import {
  WEBVIEW2_BOOTSTRAPPER_URL,
  WEBVIEW2_GATE_FORCE_KEY,
  WEBVIEW2_PROGRESS_EVENT,
  type Webview2DownloadProgress,
  type Webview2RuntimeStatus,
  webview2ForcePreview,
} from "@/lib/auth/webview2-runtime";
import { openExternalUrl } from "@/lib/utils";
import { RerunSetupButton } from "./RerunSetupButton";

type Phase = "intro" | "downloading" | "confirm" | "installing" | "success" | "failed";

function formatMb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/**
 * Windows startup gate for an outdated WebView2. Sits after the language
 * step so the copy matches the language the user just confirmed, and before
 * invite / server / login because those calls go through the webview `fetch`
 * that this runtime cannot complete.
 */
export function WebView2UpdateScreen({ onPassed }: { onPassed: () => void }) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<Phase>("intro");
  const [version, setVersion] = useState<string | null>(null);
  const [outdated, setOutdated] = useState<boolean | null>(null);
  const [received, setReceived] = useState(0);
  const [total, setTotal] = useState<number | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [failureCode, setFailureCode] = useState<string | null>(null);
  const [installedVersion, setInstalledVersion] = useState<string | null>(null);
  const [waitedSeconds, setWaitedSeconds] = useState(0);

  const versionLabel = version ?? t("auth.webview2.versionUnknown", "unavailable");

  const refresh = async (): Promise<Webview2RuntimeStatus | null> => {
    try {
      return await invoke<Webview2RuntimeStatus>("webview2_runtime_status");
    } catch {
      return null;
    }
  };

  useEffect(() => {
    let cancelled = false;
    void refresh().then((status) => {
      if (cancelled || !status) return;
      setVersion(status.version);
      setOutdated(status.outdated);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (phase !== "installing") return;
    setWaitedSeconds(0);
    const id = window.setInterval(() => setWaitedSeconds((seconds) => seconds + 1), 1000);
    return () => window.clearInterval(id);
  }, [phase]);

  useEffect(() => {
    if (phase !== "success") return;
    const id = window.setTimeout(() => {
      void invoke("restart_app").catch(() => {
        setFailureCode("relaunch-failed");
        setPhase("failed");
      });
    }, 900);
    return () => window.clearTimeout(id);
  }, [phase]);

  const failureLead = (code: string): string => {
    if (code === "download-failed") {
      return t("auth.webview2.downloadFailed", "The installer did not finish downloading. Check the network and try again.");
    }
    if (code === "relaunch-failed") {
      return t("auth.webview2.relaunchFailed", "The runtime is updated. Reopen the app to sign in.");
    }
    if (code === "still-outdated") {
      return t("auth.webview2.stillOld", "Still {{version}}. Sign-in stays unavailable until it is updated.", { version: versionLabel });
    }
    return t(
      "auth.webview2.failedLead",
      "Administrator permission was not granted, or a policy on this computer blocks WebView2. Sign-in is still unavailable.",
    );
  };

  const onStart = async () => {
    setPhase("downloading");
    setReceived(0);
    setTotal(null);
    setNote(null);
    const unlisten = await listen<Webview2DownloadProgress>(WEBVIEW2_PROGRESS_EVENT, (event) => {
      setReceived(event.payload.received);
      setTotal(event.payload.total);
    });
    try {
      await invoke("webview2_download_bootstrapper");
      setPhase("confirm");
    } catch (error) {
      const code = typeof error === "string" ? error : "";
      if (code === "cancelled") {
        setPhase("intro");
      } else {
        setFailureCode(code || "download-failed");
        setPhase("failed");
      }
    } finally {
      unlisten();
    }
  };

  const onInstall = async () => {
    setPhase("installing");
    const alreadyCurrent = outdated === false;
    try {
      const next = await invoke<string>("webview2_install_bootstrapper");
      try {
        localStorage.removeItem(WEBVIEW2_GATE_FORCE_KEY);
      } catch {
        // Same as the gate: storage failure must not block the relaunch.
      }
      // A preview on a runtime that is already new enough still runs the
      // installer. Relaunching would open this page again, because the dev
      // flag is still set. An actually old runtime must relaunch: the process
      // keeps the old binaries mapped.
      if (alreadyCurrent) {
        onPassed();
        return;
      }
      setInstalledVersion(next || null);
      setPhase("success");
    } catch (error) {
      const code = typeof error === "string" ? error : "";
      setFailureCode(code || "launch-failed");
      setPhase("failed");
    }
  };

  const onRecheck = async () => {
    setNote(t("auth.webview2.checking", "Checking…"));
    const status = await refresh();
    if (status && !status.outdated) {
      onPassed();
      return;
    }
    if (status?.version) setVersion(status.version);
    setNote(
      t("auth.webview2.stillOld", "Still {{version}}. Sign-in stays unavailable until it is updated.", {
        version: status?.version ?? versionLabel,
      }),
    );
  };

  const percent = total && total > 0 ? Math.min(100, Math.round((received / total) * 100)) : null;

  return (
    <div
      className="relative flex min-h-screen flex-col items-center justify-center bg-background p-6"
      data-testid="webview2-update"
    >
      <div className="absolute inset-x-0 top-0 h-12" data-tauri-drag-region />
      <RerunSetupButton />
      <div className="mb-8 flex flex-col items-center gap-3">
        <img src={appLogoUrl()} alt="" width={80} height={80} className="h-20 w-20 object-contain" />
        <div className="text-center">
          <h1 className="text-[22px] font-semibold tracking-tight text-foreground">{appDisplayName}</h1>
          <p className="mt-1 text-[13px] text-muted-foreground">{t("auth.tagline", "AI Ally · AI Teammate")}</p>
        </div>
      </div>

      <section className="w-full max-w-sm rounded-2xl border border-border bg-paper p-7">
        {phase === "intro" && (
          <>
            <p className="font-mono text-[11px] text-faint">{t("auth.webview2.kicker", "Update component")} · 1/3</p>
            <h2 className="mt-2 text-[17px] font-semibold text-foreground">
              {t("auth.webview2.title", "Update a component on this computer first")}
            </h2>
            <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">
              {t(
                "auth.webview2.lead",
                "WebView2 is {{version}}, below the 120.0.0.0 needed to sign in.",
                { version: versionLabel },
              )}
            </p>
            <dl className="mt-[18px] grid grid-cols-[auto_1fr] gap-x-4 gap-y-[7px] border-t border-dashed border-border pt-3.5 text-[12.5px]">
              <dt className="text-muted-foreground">{t("auth.webview2.current", "Current")}</dt>
              <dd className="font-mono text-[12px]">{versionLabel}</dd>
              <dt className="text-muted-foreground">{t("auth.webview2.required", "Required")}</dt>
              <dd className="font-mono text-[12px]">{t("auth.webview2.requiredValue", "120.0.0.0 or newer")}</dd>
            </dl>
            {note ? (
              <p className="mt-3.5 text-[12.5px] leading-snug text-ink-2">{note}</p>
            ) : null}
            <Button type="button" onClick={() => void onStart()} className="mt-[18px] h-10 w-full bg-coral text-paper hover:bg-coral/90">
              {t("auth.webview2.start", "Start update")}
            </Button>
            <button type="button" onClick={() => void onRecheck()} className="mt-3 block w-full text-center text-[12px] text-muted-foreground hover:text-foreground">
              {t("auth.webview2.recheck", "I already installed it. Check again")}
            </button>
          </>
        )}

        {phase === "downloading" && (
          <>
            <p className="font-mono text-[11px] text-faint">{t("auth.webview2.kicker", "Update component")} · 2/3</p>
            <h2 className="mt-2 text-[17px] font-semibold text-foreground">
              {t("auth.webview2.downloadingTitle", "Downloading the installer")}
            </h2>
            <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">
              {t("auth.webview2.downloadingLead", "Downloading the WebView2 bootstrapper from Microsoft.")}
            </p>
            <div className="mt-[18px] h-1 overflow-hidden rounded-full bg-selected">
              <div
                className="h-full bg-foreground transition-[width]"
                style={{ width: percent === null ? "40%" : `${percent}%` }}
              />
            </div>
            <p className="mt-2 font-mono text-[11px] text-faint">
              {total
                ? `${formatMb(received)} MB / ${formatMb(total)} MB`
                : `${formatMb(received)} MB`}
            </p>
            <Button
              type="button"
              variant="outline"
              onClick={() => void invoke("webview2_cancel_download")}
              className="mt-[18px] h-10 w-full border-border bg-paper text-foreground hover:bg-selected/45"
            >
              {t("auth.webview2.cancel", "Cancel")}
            </Button>
          </>
        )}

        {phase === "confirm" && (
          <>
            <p className="font-mono text-[11px] text-faint">{t("auth.webview2.kicker", "Update component")} · 3/3</p>
            <h2 className="mt-2 text-[17px] font-semibold text-foreground">
              {t("auth.webview2.confirmTitle", "Allow Windows to install")}
            </h2>
            <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">
              {t(
                "auth.webview2.confirmLead",
                "Windows will ask for permission. After you choose Yes, progress returns to this page. Installation needs an administrator.",
              )}
            </p>
            <Button type="button" onClick={() => void onInstall()} className="mt-[18px] h-10 w-full bg-coral text-paper hover:bg-coral/90">
              {t("auth.webview2.continue", "Continue")}
            </Button>
            <button type="button" onClick={() => setPhase("intro")} className="mt-3 block w-full text-center text-[12px] text-muted-foreground hover:text-foreground">
              {t("auth.webview2.back", "Back")}
            </button>
          </>
        )}

        {phase === "installing" && (
          <>
            <p className="font-mono text-[11px] text-faint">{t("auth.webview2.kicker", "Update component")} · 3/3</p>
            <h2 className="mt-2 text-[17px] font-semibold text-foreground">
              {t("auth.webview2.installingTitle", "Installing")}
            </h2>
            <div className="mt-[18px] h-1 overflow-hidden rounded-full bg-selected">
              <div
                className="h-full w-2/5 bg-foreground"
                style={{ animation: "webview2-slide 1.1s ease-in-out infinite" }}
              />
            </div>
            <style>{"@keyframes webview2-slide { 0% { transform: translateX(-120%); } 100% { transform: translateX(280%); } }"}</style>
            <p className="mt-2 font-mono text-[11px] text-faint">
              {t("auth.webview2.installingElapsed", "Waited {{seconds}}s", { seconds: waitedSeconds })}
            </p>
          </>
        )}

        {phase === "success" && (
          <>
            <p className="font-mono text-[11px] text-faint">{t("auth.webview2.kicker", "Update component")}</p>
            <h2 className="mt-2 text-[17px] font-semibold text-foreground">
              {t("auth.webview2.successTitle", "Updated to {{version}}", {
                version: installedVersion ?? t("auth.webview2.versionUnknown", "unavailable"),
              })}
            </h2>
            <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">
              {t("auth.webview2.successLead", "Reopening, then you can sign in.")}
            </p>
          </>
        )}

        {phase === "failed" && (
          <>
            <p className="font-mono text-[11px] text-faint">{t("auth.webview2.kicker", "Update component")}</p>
            <h2 className="mt-2 text-[17px] font-semibold text-foreground">
              {t("auth.webview2.failedTitle", "Installation did not finish")}
            </h2>
            <p className="mt-3.5 text-[12px] leading-relaxed text-destructive">{failureLead(failureCode ?? "launch-failed")}</p>
            <Button type="button" onClick={() => { setFailureCode(null); setPhase("intro"); }} className="mt-[18px] h-10 w-full bg-coral text-paper hover:bg-coral/90">
              {t("auth.webview2.retry", "Try again")}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => void openExternalUrl(WEBVIEW2_BOOTSTRAPPER_URL)}
              className="mt-2 h-10 w-full border-border bg-paper text-foreground hover:bg-selected/45"
            >
              {t("auth.webview2.official", "Open Microsoft's official installer")}
            </Button>
          </>
        )}
      </section>
    </div>
  );
}
