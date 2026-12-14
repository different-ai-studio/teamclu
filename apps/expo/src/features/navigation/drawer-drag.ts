/** Pure geometry for the nav drawer's drag; see NavDrawer.tsx. */

/**
 * Where a released drag settles, from how far it travelled (`dx`, px) and how
 * fast it was thrown (`vx`, px/ms). Same thresholds as the iOS drawer: past a
 * third of the width, or a flick, and it goes; otherwise it springs back.
 */
export function settleDrawer(
  wasOpen: boolean,
  dx: number,
  vx: number,
  width: number,
): boolean {
  if (wasOpen) return !(dx < -width * 0.35 || vx < -0.5);
  return dx > width * 0.35 || vx > 0.5;
}

/**
 * The drawer's offset under the finger: open sits at 0, closed at `-width`,
 * and a drag never pulls it past either end.
 */
export function dragOffset(wasOpen: boolean, dx: number, width: number): number {
  const base = wasOpen ? 0 : -width;
  return Math.max(-width, Math.min(0, base + dx));
}

/** A move that reads as a horizontal drag rather than a scroll or a tap. */
export function isHorizontalDrag(dx: number, dy: number): boolean {
  return Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.2;
}
