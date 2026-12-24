import type { Shortcut } from "./shortcut-types";

/**
 * Where tapping a leaf shortcut goes. Folders have no target — they expand in
 * place (see `ShortcutTree`).
 */
export async function openShortcutTarget(
  shortcut: Shortcut,
  router: {
    push: (href: string | { pathname: string; params: Record<string, string> }) => void;
  },
) {
  if (!shortcut.target) return;
  if (shortcut.nodeType === "session") {
    router.push(`/(app)/sessions/${shortcut.target}`);
    return;
  }
  if (shortcut.nodeType === "url" || shortcut.nodeType === "external") {
    if (!isWebUrl(shortcut.target)) return;
    router.push({
      pathname: "/(app)/shortcut-web",
      params: { url: shortcut.target, title: shortcut.label },
    });
    return;
  }
}

/**
 * Only `http(s)` reaches the WebView — iOS `ShortcutPresentation.destination`
 * makes the same check and returns `.disabled` for everything else.
 *
 * Shortcut targets are team data: anyone who can create a shortcut chooses the
 * string, and it was being handed to `WebView source={{ uri }}` unexamined. A
 * `javascript:` or `file:` target is not a link, and the check belongs here
 * rather than in the WebView, so a bad target renders as an inert row instead
 * of opening a screen that then fails.
 */
export function isWebUrl(target: string | null | undefined): boolean {
  if (!target) return false;
  try {
    const scheme = new URL(target).protocol.toLowerCase();
    return scheme === "http:" || scheme === "https:";
  } catch {
    // Not absolute, so there is no scheme to trust.
    return false;
  }
}
