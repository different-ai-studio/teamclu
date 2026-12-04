/**
 * Wait for the daemon's local HTTP to come up and watch the skill set.
 *
 * STR-11: split out of `hooks/useAppInit.ts`, which exported ten unrelated
 * hooks and one event-name constant from one 647-line file.
 */
import { useEffect, useState } from "react";
import i18n from "@/lib/i18n";
import { capabilities } from "@/lib/config/platform";
import { isTauri } from "@/lib/utils";
import { useWorkspaceStore } from "@/stores/workspace";
import { probeDaemonHttp, invalidateDaemonConnection } from "@/lib/daemon/daemon-local-client";
import { useDaemonOnboardingStore } from "@/stores/daemon-onboarding";
import { getSkillDirectories, loadAllSkills } from "@/lib/skills/loader";
import { daemonPortFileDisplayPath } from "@/lib/daemon/daemon-paths";
import { markStartup } from "@/lib/telemetry/startup-perf";
import { SKILLS_CHANGED_EVENT } from "@/lib/skills/changed-event";

const DAEMON_HTTP_PROBE_ATTEMPTS = 12;
const DAEMON_HTTP_PROBE_INTERVAL_MS = 500;

async function probeDaemonHttpWithRetry(): Promise<Awaited<ReturnType<typeof probeDaemonHttp>>> {
  let last = await probeDaemonHttp();
  if (last.ok) return last;
  for (let i = 1; i < DAEMON_HTTP_PROBE_ATTEMPTS; i++) {
    await new Promise((resolve) => setTimeout(resolve, DAEMON_HTTP_PROBE_INTERVAL_MS));
    invalidateDaemonConnection();
    last = await probeDaemonHttp();
    if (last.ok) return last;
  }
  return last;
}

export function useWorkspaceInit() {
  const workspacePath = useWorkspaceStore((s) => s.workspacePath);
  const setDaemonHttpReady = useWorkspaceStore((s) => s.setDaemonHttpReady);
  const daemonHttpReady = useWorkspaceStore((s) => s.daemonHttpReady);
  const daemonOnboardingStatus = useDaemonOnboardingStore((s) => s.status);
  const [daemonConnectionError, setDaemonConnectionError] = useState<string | null>(null);
  const [initialWorkspaceResolved, setInitialWorkspaceResolved] = useState(false);

  // The desktop has no workspace of its own (ADR-0017). Nothing is restored
  // from a previous launch and there is no default to show: the window has a
  // folder only while an open session seats this machine's agent in one
  // (App.tsx). Nothing else needs a folder, so the skeleton comes down at once.
  useEffect(() => {
    setInitialWorkspaceResolved(true);
    markStartup("workspace-restored");
  }, []);

  // Probe daemon HTTP — required on desktop.
  useEffect(() => {
    if (!capabilities.workspace) return;
    setDaemonConnectionError(null);

    if (!isTauri()) {
      setDaemonHttpReady(true);
      return;
    }

    let cancelled = false;
    void (async () => {
      const probe = await probeDaemonHttpWithRetry();
      if (cancelled) return;
      const ready = probe.ok;
      setDaemonHttpReady(ready);
      if (ready) {
        setDaemonConnectionError(null);
        markStartup("daemon-ready");
      } else {
        const message =
          probe.reason === "port_file_missing"
            ? i18n.t("daemon.connection.portFileMissing", {
                path: daemonPortFileDisplayPath,
              })
            : probe.reason === "token_invalid"
              ? i18n.t("daemon.connection.tokenExchangeFailed")
              : probe.reason === "not_running"
                ? i18n.t("daemon.connection.healthCheckFailed")
                : i18n.t("daemon.connection.notConnected");
        setDaemonConnectionError(message);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [setDaemonHttpReady]);

  // daemon-onboarding may finish recovering after the first probe; re-probe
  // once it reports ready so the shell clears the stale error toast.
  useEffect(() => {
    if (!isTauri() || daemonOnboardingStatus !== "ready") return;

    let cancelled = false;
    void (async () => {
      const probe = await probeDaemonHttp();
      if (cancelled || !probe.ok) return;
      setDaemonHttpReady(true);
      setDaemonConnectionError(null);
    })();

    return () => {
      cancelled = true;
    };
  }, [daemonOnboardingStatus, setDaemonHttpReady]);

  // The gateways reply in the app's language; amuxd keeps it device-scoped.
  // Push it whenever the daemon comes up so a daemon that was down for a
  // language change still catches up.
  useEffect(() => {
    if (!isTauri() || !daemonHttpReady) return;
    void import("@tauri-apps/api/core")
      .then((m) => m.invoke("set_config_locale", { locale: i18n.language }))
      .catch(() => {});
  }, [daemonHttpReady]);

  useEffect(() => {
    if (!workspacePath || !isTauri()) return;

    let cancelled = false;
    let unlisten: (() => void) | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let watchedDirs: string[] = [];
    let skillDirs: string[] = [];
    let lastSkillSignature = "";
    let hasObservedSkillChange = false;
    let changeVersion = 0;

    const QUIET_WINDOW_MS = 3000;
    const SIGNATURE_CONFIRM_MS = 1200;

    const normalizePath = (value: string) => value.replace(/\\/g, "/").replace(/\/$/, "");
    const isSkillFileChange = (path: string) => {
      const normalizedPath = normalizePath(path);
      return skillDirs.some((dir) => {
        const normalizedDir = normalizePath(dir);
        return normalizedPath === normalizedDir || normalizedPath.startsWith(`${normalizedDir}/`);
      });
    };

    const buildSkillSignature = async () => {
      const { skills } = await loadAllSkills(workspacePath);
      return JSON.stringify(
        skills
          .map((skill) => ({
            filename: skill.filename,
            source: skill.source,
            dirPath: skill.dirPath,
            content: skill.content,
          }))
          .sort((a, b) => `${a.dirPath}/${a.filename}`.localeCompare(`${b.dirPath}/${b.filename}`)),
      );
    };

    const refreshSkillState = async (versionAtSchedule: number) => {
      if (versionAtSchedule !== changeVersion || cancelled) return;

      const firstSignature = await buildSkillSignature();
      await new Promise((resolve) => setTimeout(resolve, SIGNATURE_CONFIRM_MS));
      if (versionAtSchedule !== changeVersion || cancelled) return;

      const secondSignature = await buildSkillSignature();
      if (firstSignature !== secondSignature) return;

      if (secondSignature !== lastSkillSignature) {
        const isFirstObservedChange = !hasObservedSkillChange;
        hasObservedSkillChange = true;
        lastSkillSignature = secondSignature;
        // Suppress restart prompts caused by startup-time churn while the
        // initial watcher baseline is stabilizing.
        if (isFirstObservedChange) return;
        window.dispatchEvent(new CustomEvent(SKILLS_CHANGED_EVENT));
      }
    };

    void (async () => {
      try {
        const [{ invoke }, { listen }, { exists }] = await Promise.all([
          import("@tauri-apps/api/core"),
          import("@tauri-apps/api/event"),
          import("@tauri-apps/plugin-fs"),
        ]);

        skillDirs = await getSkillDirectories(workspacePath);
        lastSkillSignature = await buildSkillSignature();
        const watchableDirs = new Set<string>();

        for (const dir of skillDirs) {
          if (await exists(dir)) {
            watchableDirs.add(dir);
            continue;
          }

          const parentDir = dir.replace(/\/[^/]+$/, "");
          if (parentDir && await exists(parentDir)) {
            watchableDirs.add(parentDir);
          }
        }

        watchedDirs = Array.from(watchableDirs);
        await Promise.all(
          watchedDirs.map((path) =>
            invoke("watch_directory", { path }).catch((error) => {
              console.warn("[SkillsWatch] Failed to watch directory:", path, error);
            }),
          ),
        );

        if (cancelled) return;

        unlisten = await listen<{ paths: string[]; directories: string[] }>("file-change-batch", (event) => {
          if (!event.payload.paths.some(isSkillFileChange)) return;

          changeVersion += 1;
          const versionAtSchedule = changeVersion;
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            void refreshSkillState(versionAtSchedule);
          }, QUIET_WINDOW_MS);
        });
      } catch (error) {
        console.warn("[SkillsWatch] Failed to initialize skill watcher:", error);
      }
    })();

    return () => {
      cancelled = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      unlisten?.();

      void (async () => {
        if (watchedDirs.length === 0) return;
        try {
          const { invoke } = await import("@tauri-apps/api/core");
          await Promise.all(
            watchedDirs.map((path) =>
              invoke("unwatch_directory", { path }).catch((error) => {
                console.warn("[SkillsWatch] Failed to unwatch directory:", path, error);
              }),
            ),
          );
        } catch (error) {
          console.warn("[SkillsWatch] Failed to cleanup skill watchers:", error);
        }
      })();
    };
  }, [workspacePath]);

  return { initialWorkspaceResolved, daemonConnectionError, setDaemonConnectionError };
}
