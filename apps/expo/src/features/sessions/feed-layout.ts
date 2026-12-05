import { dayLabel, isSameCalendarDay } from "./components/day-separator-labels";

/**
 * IM-style rhythm for the chat feed, ported from iOS `feedTimeMarkers` and
 * `feedSenderRunStarts` (`AMUXCore/Models/FeedTimeMarkers.swift`).
 *
 * - A centred time label above a row: the day and time on the first row of a
 *   calendar day, just the time after a pause of more than five minutes (as
 *   in WeChat). Rows inside a steady conversation get none, so bubbles do not
 *   each carry a clock.
 * - A sender run: consecutive rows from one sender with no marker between
 *   them. Only the first draws the name and avatar.
 */

export const FEED_TIME_GAP_MS = 5 * 60 * 1000;

export type FeedLayoutRow = {
  key: string;
  createdAt: string;
  /** Who the row speaks for; null for system rows, which break a run. */
  senderId: string | null;
};

export type FeedTimeMarker = { kind: "day" | "time"; createdAt: string };

export type FeedLayout = {
  markers: Map<string, FeedTimeMarker>;
  runStarts: Set<string>;
};

export function feedLayout(rows: readonly FeedLayoutRow[], gapMs = FEED_TIME_GAP_MS): FeedLayout {
  const markers = new Map<string, FeedTimeMarker>();
  const runStarts = new Set<string>();
  let previousAt: string | null = null;
  let previousSender: string | null = null;
  for (const row of rows) {
    const at = Date.parse(row.createdAt);
    if (!Number.isNaN(at)) {
      if (previousAt === null || !isSameCalendarDay(previousAt, row.createdAt)) {
        markers.set(row.key, { kind: "day", createdAt: row.createdAt });
      } else if (at - Date.parse(previousAt) > gapMs) {
        markers.set(row.key, { kind: "time", createdAt: row.createdAt });
      }
      previousAt = row.createdAt;
    }
    if (row.senderId !== null) {
      if (row.senderId !== previousSender || markers.has(row.key)) runStarts.add(row.key);
    }
    previousSender = row.senderId;
  }
  return { markers, runStarts };
}

/** "Yesterday 09:47" on a day marker, "09:47" on a time marker. */
export function feedTimeMarkerLabel(
  marker: FeedTimeMarker,
  formatTime: (iso: string) => string,
  nowMs: number = Date.now(),
): string {
  const time = formatTime(marker.createdAt);
  if (marker.kind === "time") return time;
  return [dayLabel(marker.createdAt, nowMs), time].filter(Boolean).join(" ");
}
