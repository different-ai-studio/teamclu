import { LayoutAnimation } from "react-native";

/**
 * Animates the next layout commit: rows that move slide, rows that go away
 * fade. Call it just before the state change that reorders or removes rows.
 * Best-effort — a no-op where LayoutAnimation is unavailable (tests, web).
 */
export function animateNextLayout(durationMs = 220): void {
  try {
    LayoutAnimation?.configureNext?.(
      LayoutAnimation.create(durationMs, "easeInEaseOut", "opacity"),
    );
  } catch {
    // Not supported here; the change just happens.
  }
}

/** The ids of a list in order, as one comparable string. */
export function listSignature(ids: readonly string[]): string {
  return ids.join("\u0000");
}
