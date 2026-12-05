import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";
import { isWindowsPlatform } from "@/lib/platform";
import { isTauri } from "@/lib/utils";

/** Microsoft's permanent Evergreen bootstrapper link. */
export const WEBVIEW2_BOOTSTRAPPER_URL =
  "https://go.microsoft.com/fwlink/p/?LinkId=2124703";

/**
 * Dev-only localStorage switch. The desktop window has no console shortcut,
 * so the usual way to preview this page is
 * `VITE_TEAMCLU_FORCE_WEBVIEW2_GATE=true` on `pnpm tauri:dev`.
 */
export const WEBVIEW2_GATE_FORCE_KEY = "teamclu.dev.forceWebview2Gate";

export const WEBVIEW2_PROGRESS_EVENT = "webview2-install-progress";

export interface Webview2RuntimeStatus {
  version: string | null;
  outdated: boolean;
}

export interface Webview2DownloadProgress {
  received: number;
  total: number | null;
}

export function webview2GateRequired(outdated: boolean, forcePreview: boolean): boolean {
  return outdated || forcePreview;
}

export function webview2ForcePreview(): boolean {
  if (!import.meta.env.DEV) return false;
  if (import.meta.env.VITE_TEAMCLU_FORCE_WEBVIEW2_GATE === "true") return true;
  try {
    return localStorage.getItem(WEBVIEW2_GATE_FORCE_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * The gate is a Windows desktop concern. Vitest on a Windows machine would
 * otherwise hold every AuthGate render on a command the test harness does
 * not provide; a failed lookup is treated as "current" so login is never
 * blocked by the probe itself.
 */
export function shouldOfferWebView2Gate(): boolean {
  if (import.meta.env.VITEST) return false;
  return isTauri() && isWindowsPlatform();
}

export async function readWebView2Gate(): Promise<boolean> {
  try {
    const status = await invoke<Webview2RuntimeStatus>("webview2_runtime_status");
    return webview2GateRequired(status.outdated, webview2ForcePreview());
  } catch {
    return false;
  }
}

export function useWebView2Gate(): {
  phase: "skip" | "checking" | "required";
  pass: () => void;
} {
  const [phase, setPhase] = useState<"skip" | "checking" | "required">(() =>
    shouldOfferWebView2Gate() ? "checking" : "skip",
  );

  const pass = useCallback(() => {
    try {
      localStorage.removeItem(WEBVIEW2_GATE_FORCE_KEY);
    } catch {
      // A private-mode storage failure must not trap the user on this page.
    }
    setPhase("skip");
  }, []);

  useEffect(() => {
    if (phase !== "checking") return;
    let cancelled = false;
    void readWebView2Gate().then((required) => {
      if (!cancelled) setPhase(required ? "required" : "skip");
    });
    return () => {
      cancelled = true;
    };
  }, [phase]);

  return { phase, pass };
}
