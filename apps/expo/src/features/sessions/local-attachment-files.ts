import { bucketPathFromAttachmentUrl } from "./message-attachments";

/**
 * The files this device uploaded in this run, by remote URL and bucket path,
 * so the sender's own bubble shows the picture from the local file at once
 * instead of downloading what it has just uploaded (#2455).
 *
 * Display only: the wire format never carries a local URI. Process-local, so
 * after a restart the bubble loads the remote URL as before. A local file that
 * fails to load is forgotten, and the bubble falls back to the remote URL.
 */
export type LocalAttachmentRegistry = ReadonlyMap<string, string>;

const registry = new Map<string, string>();
const listeners = new Set<() => void>();
let version = 0;

function urlKey(url: string): string {
  return `url:${url}`;
}

function pathKey(path: string): string {
  return `path:${path}`;
}

function notify(): void {
  version += 1;
  for (const listener of listeners) listener();
}

/** Called once an upload of `localUri` has landed at `path` / `publicUrl`. */
export function rememberLocalAttachmentFile(
  uploaded: { path: string; publicUrl: string },
  localUri: string,
): void {
  if (!localUri) return;
  if (uploaded.publicUrl) registry.set(urlKey(uploaded.publicUrl), localUri);
  if (uploaded.path) registry.set(pathKey(uploaded.path), localUri);
  notify();
}

/** Drops every entry pointing at `localUri` (the file is gone or unreadable). */
export function forgetLocalAttachmentFile(localUri: string): void {
  let changed = false;
  for (const [key, value] of registry) {
    if (value === localUri) {
      registry.delete(key);
      changed = true;
    }
  }
  if (changed) notify();
}

/**
 * The local file to show for an attachment URL, or null to load the URL.
 * Matches the URL itself, then the bucket path it names — the same file can
 * reach a bubble as a public object URL or as `/v1/attachments/<path>`.
 */
export function localUriForAttachment(url: string, from: LocalAttachmentRegistry): string | null {
  const byUrl = from.get(urlKey(url));
  if (byUrl) return byUrl;
  const path = bucketPathFromAttachmentUrl(url);
  return path ? from.get(pathKey(path)) ?? null : null;
}

export function localAttachmentRegistry(): LocalAttachmentRegistry {
  return registry;
}

export function subscribeLocalAttachmentFiles(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function localAttachmentFilesVersion(): number {
  return version;
}

/** Test-only reset. */
export function clearLocalAttachmentFiles(): void {
  registry.clear();
  notify();
}
