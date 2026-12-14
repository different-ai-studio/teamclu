import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useAutoRestartOrchestration } from "../use-auto-restart";
import { useUpdaterStore } from "@/stores/updater";
import { useAutoUpdatePreferenceStore } from "@/stores/auto-update-preference-store";
import { appStoragePrefix } from "@/lib/config/build-config";

const ATTEMPTS_KEY = `${appStoragePrefix}-auto-update-restart-attempts`;

describe("auto-restart failure retry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.removeItem(ATTEMPTS_KEY);
    useAutoUpdatePreferenceStore.setState({ mode: "auto-restart" });
    useUpdaterStore.setState({
      update: { state: "idle" },
      pendingUpdate: null,
      restart: vi.fn(),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.removeItem(ATTEMPTS_KEY);
    useUpdaterStore.setState({ update: { state: "idle" }, pendingUpdate: null });
  });

  it("does not restart the app when the install failed", () => {
    const restart = vi.fn();
    useUpdaterStore.setState({
      update: {
        state: "error",
        version: "9.9.9",
        errorMessage: "install failed",
        restartFailed: false,
      },
      restart,
    });

    renderHook(() => useAutoRestartOrchestration());
    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    expect(restart).not.toHaveBeenCalled();
    expect(localStorage.getItem(ATTEMPTS_KEY)).toBeNull();
  });

  it("retries a relaunch that did not exit", () => {
    const restart = vi.fn();
    useUpdaterStore.setState({
      update: {
        state: "error",
        version: "9.9.9",
        restartFailed: true,
        errorMessage: "Failed to restart.",
      },
      restart,
    });

    renderHook(() => useAutoRestartOrchestration());
    expect(restart).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(30_000);
    });

    expect(restart).toHaveBeenCalledTimes(1);
  });

  it("keeps the retry count across a fresh launch and clears it once this build is current", () => {
    localStorage.setItem(ATTEMPTS_KEY, JSON.stringify({ version: "9.9.9", count: 2 }));
    useUpdaterStore.setState({ update: { state: "idle" } });

    renderHook(() => useAutoRestartOrchestration());
    expect(JSON.parse(localStorage.getItem(ATTEMPTS_KEY) ?? "null")).toEqual({
      version: "9.9.9",
      count: 2,
    });

    act(() => {
      useUpdaterStore.setState({ update: { state: "up-to-date" } });
    });

    expect(localStorage.getItem(ATTEMPTS_KEY)).toBeNull();
  });
});
