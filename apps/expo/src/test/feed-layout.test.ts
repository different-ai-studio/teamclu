import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/i18n", () => ({ t: (key: string) => key }));
vi.mock("../lib/i18n/locale", () => ({ dateLocale: () => "en-US" }));

const { feedLayout, feedTimeMarkerLabel } = await import("../features/sessions/feed-layout");

const at = (h: number, m: number, day = 14) => new Date(2026, 9, day, h, m).toISOString();
const row = (key: string, createdAt: string, senderId: string | null) => ({ key, createdAt, senderId });

describe("feedLayout markers", () => {
  it("puts the day on the first row and nothing on rows within five minutes", () => {
    const { markers } = feedLayout([row("a", at(9, 0), "x"), row("b", at(9, 4), "x")]);
    expect(markers.get("a")?.kind).toBe("day");
    expect(markers.has("b")).toBe(false);
  });

  it("adds a time after a pause over five minutes and a day after midnight", () => {
    const { markers } = feedLayout([
      row("a", at(9, 0), "x"),
      row("b", at(9, 6), "x"),
      row("c", at(0, 1, 15), "x"),
    ]);
    expect(markers.get("b")?.kind).toBe("time");
    expect(markers.get("c")?.kind).toBe("day");
  });
});

describe("feedLayout runs", () => {
  it("starts a run on a new sender, a marker, or after a system row", () => {
    const { runStarts } = feedLayout([
      row("a", at(9, 0), "alice"),
      row("b", at(9, 1), "alice"),
      row("c", at(9, 2), "agent"),
      row("d", at(9, 3), null),
      row("e", at(9, 4), "agent"),
      row("f", at(9, 20), "agent"),
    ]);
    expect([...runStarts]).toEqual(["a", "c", "e", "f"]);
  });
});

describe("feedTimeMarkerLabel", () => {
  it("joins day and time on a day marker, time only otherwise", () => {
    const fmt = () => "09:47";
    const now = new Date(2026, 9, 15, 12, 0).getTime();
    expect(feedTimeMarkerLabel({ kind: "day", createdAt: at(9, 47) }, fmt, now)).toBe("Yesterday 09:47");
    expect(feedTimeMarkerLabel({ kind: "time", createdAt: at(9, 47) }, fmt, now)).toBe("09:47");
  });
});
