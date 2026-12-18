import { describe, expect, it } from "vitest";

import {
  dragOffset,
  isHorizontalDrag,
  settleDrawer,
} from "../features/navigation/drawer-drag";

const W = 300;

describe("dragOffset", () => {
  it("follows the finger from either end and never overshoots", () => {
    expect(dragOffset(false, 0, W)).toBe(-W);
    expect(dragOffset(false, 120, W)).toBe(-180);
    expect(dragOffset(false, 999, W)).toBe(0);
    expect(dragOffset(false, -50, W)).toBe(-W);
    expect(dragOffset(true, -120, W)).toBe(-120);
    expect(dragOffset(true, 80, W)).toBe(0);
    expect(dragOffset(true, -999, W)).toBe(-W);
  });
});

describe("settleDrawer", () => {
  it("opens past a third of the width or on a flick, else springs back", () => {
    expect(settleDrawer(false, W * 0.3, 0, W)).toBe(false);
    expect(settleDrawer(false, W * 0.4, 0, W)).toBe(true);
    expect(settleDrawer(false, 30, 0.8, W)).toBe(true);
  });

  it("closes past a third of the width or on a flick, else stays open", () => {
    expect(settleDrawer(true, -W * 0.3, 0, W)).toBe(true);
    expect(settleDrawer(true, -W * 0.4, 0, W)).toBe(false);
    expect(settleDrawer(true, -30, -0.8, W)).toBe(false);
  });
});

describe("isHorizontalDrag", () => {
  it("ignores taps and vertical scrolls", () => {
    expect(isHorizontalDrag(4, 0)).toBe(false);
    expect(isHorizontalDrag(20, 40)).toBe(false);
    expect(isHorizontalDrag(20, 18)).toBe(false);
    expect(isHorizontalDrag(-24, 5)).toBe(true);
  });
});
