/**
 * Settings → "Check for updates". The prompt mounted at the app root owns the
 * update check and its dialog; this is how a button elsewhere asks it to check
 * right now, past the usual interval and past a "Later" on the same version.
 */

export type ManualUpdateCheckResult =
  /** A newer version was found; the update dialog is now showing. */
  | { kind: "available"; version: string }
  | { kind: "upToDate" }
  /** No update channel in this build (iOS, dev build, unknown versionCode). */
  | { kind: "unsupported" }
  | { kind: "failed" };

type Handler = () => Promise<ManualUpdateCheckResult>;

let handler: Handler | null = null;

/** Called by the root prompt; returns the unregister function. */
export function registerManualUpdateCheck(next: Handler): () => void {
  handler = next;
  return () => {
    if (handler === next) handler = null;
  };
}

export function isManualUpdateCheckAvailable(): boolean {
  return handler !== null;
}

export async function requestManualUpdateCheck(): Promise<ManualUpdateCheckResult> {
  if (!handler) return { kind: "unsupported" };
  try {
    return await handler();
  } catch {
    return { kind: "failed" };
  }
}
