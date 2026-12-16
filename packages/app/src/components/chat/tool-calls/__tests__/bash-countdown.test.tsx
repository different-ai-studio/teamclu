import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BashCountdownMeter } from "../BashCountdownMeter";
import { bashCountdownFraction, declaredBashTimeoutSecs } from "../bash-countdown";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}));

describe("declaredBashTimeoutSecs", () => {
  it("reads a numeric timeout from arguments or raw input", () => {
    expect(declaredBashTimeoutSecs({ arguments: { timeout: 60 } })).toBe(60);
    expect(declaredBashTimeoutSecs({ arguments: { timeout: "90" } })).toBe(90);
    expect(declaredBashTimeoutSecs({ arguments: {}, rawInput: { timeout: 30 } })).toBe(30);
  });

  it("ignores a missing, zero, or unbounded timeout", () => {
    expect(declaredBashTimeoutSecs({ arguments: { command: "ps" } })).toBeNull();
    expect(declaredBashTimeoutSecs({ arguments: { timeout: 0 } })).toBeNull();
    expect(declaredBashTimeoutSecs({ arguments: { timeout: -1 } })).toBeNull();
  });
});

describe("bashCountdownFraction", () => {
  it("shrinks from full to empty across the timeout", () => {
    expect(bashCountdownFraction(0, 10, 0)).toBe(1);
    expect(bashCountdownFraction(0, 10, 5_000)).toBe(0.5);
    expect(bashCountdownFraction(0, 10, 10_000)).toBe(0);
    expect(bashCountdownFraction(0, 10, 12_000)).toBe(0);
  });
});

describe("BashCountdownMeter", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("moves the fill as time passes", () => {
    const start = new Date("2026-12-16T11:00:00.000Z");
    let now = start.getTime();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let frame: FrameRequestCallback | undefined;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frame = cb;
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {
      frame = undefined;
    });

    render(<BashCountdownMeter timeoutSecs={10} startMs={start.getTime()} />);
    const fill = screen.getByTestId("bash-countdown-fill");
    expect(fill.style.transform).toBe("scaleX(1)");

    now += 2_500;
    frame?.(0);
    expect(fill.style.transform).toBe("scaleX(0.75)");

    now += 7_500;
    frame?.(0);
    expect(fill.style.transform).toBe("scaleX(0)");
  });
});
