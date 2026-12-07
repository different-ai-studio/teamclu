import { describe, expect, it, vi } from "vitest";

import { createEffectOwnedResource } from "../features/sessions/effect-owned-resource";

function fakeController() {
  return { dispose: vi.fn().mockResolvedValue(undefined) };
}

describe("createEffectOwnedResource", () => {
  it("disposes the controller this effect run created, not a stale one", () => {
    // Effect run 1 creates A; run 2 (deps changed) creates B. Each run's
    // cleanup must dispose its own controller — the bug disposed the closure
    // value (null on run 1), leaking A with a live markSessionRead subscription.
    const run1 = createEffectOwnedResource<ReturnType<typeof fakeController>>();
    const a = fakeController();
    expect(run1.adopt(a)).toBe(true);

    run1.release(); // cleanup of run 1
    expect(a.dispose).toHaveBeenCalledTimes(1);

    const run2 = createEffectOwnedResource<ReturnType<typeof fakeController>>();
    const b = fakeController();
    run2.adopt(b);
    run2.release();
    expect(b.dispose).toHaveBeenCalledTimes(1);
    expect(a.dispose).toHaveBeenCalledTimes(1);
  });

  it("disposes a controller whose async setup finished after cleanup", () => {
    const run = createEffectOwnedResource<ReturnType<typeof fakeController>>();
    run.release();
    const late = fakeController();
    expect(run.adopt(late)).toBe(false);
    expect(late.dispose).toHaveBeenCalledTimes(1);
    expect(run.released).toBe(true);
  });

  it("release is idempotent", () => {
    const run = createEffectOwnedResource<ReturnType<typeof fakeController>>();
    const c = fakeController();
    run.adopt(c);
    run.release();
    run.release();
    expect(c.dispose).toHaveBeenCalledTimes(1);
  });
});
