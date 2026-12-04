import { isWindowsPlatform } from '@/lib/platform'

/** True when an OS/Tauri drop should attach to chat instead of copying into the workspace. */
export function isChatInputDropTarget(el: Element | null | undefined): boolean {
  return Boolean(el?.closest('[data-testid="chat-input-area"]'))
}

/**
 * Tauri types every `tauri://drag-drop` position as physical pixels, but only
 * the Windows drop handler actually emits them (`ScreenToClient` on a
 * DPI-aware HWND). macOS `NSDraggingLocation` and GTK widget coordinates are
 * already in the same space as `getBoundingClientRect`. Dividing those by
 * `devicePixelRatio` misses the composer on a Retina display.
 *
 * `position` is the raw event payload. Callers that also use
 * `elementFromPoint` must pass this result there, and the raw payload to
 * `isPointOverElement` — that helper converts on its own.
 */
export function osDropClientPosition(position: { x: number; y: number }): { x: number; y: number } {
  if (!isWindowsPlatform()) return position
  const scale = window.devicePixelRatio
  if (!Number.isFinite(scale) || scale <= 0 || scale === 1) return position
  return { x: position.x / scale, y: position.y / scale }
}

/** `position` is a raw Tauri drag-drop payload, not a CSS point. */
export function isPointOverElement(
  position: { x: number; y: number },
  el: Element | null | undefined,
): boolean {
  if (!el) return false
  const point = osDropClientPosition(position)
  const rect = el.getBoundingClientRect()
  return (
    point.x >= rect.left &&
    point.x <= rect.right &&
    point.y >= rect.top &&
    point.y <= rect.bottom
  )
}
