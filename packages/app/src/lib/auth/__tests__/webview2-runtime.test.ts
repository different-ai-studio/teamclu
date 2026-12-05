import { afterEach, describe, expect, it } from "vitest";
import {
  WEBVIEW2_GATE_FORCE_KEY,
  shouldOfferWebView2Gate,
  webview2ForcePreview,
  webview2GateRequired,
} from "../webview2-runtime";

describe("webview2 gate", () => {
  afterEach(() => {
    localStorage.removeItem(WEBVIEW2_GATE_FORCE_KEY);
  });

  it("requires the page when the runtime is below the line", () => {
    expect(webview2GateRequired(true, false)).toBe(true);
    expect(webview2GateRequired(false, false)).toBe(false);
  });

  it("requires the page for a dev preview even when the runtime is current", () => {
    expect(webview2GateRequired(false, true)).toBe(true);
  });

  it("reads the dev preview flag only in dev", () => {
    localStorage.setItem(WEBVIEW2_GATE_FORCE_KEY, "1");
    expect(webview2ForcePreview()).toBe(import.meta.env.DEV);
  });

  it("does not offer the gate under vitest, where the desktop command is absent", () => {
    expect(import.meta.env.VITEST).toBeTruthy();
    expect(shouldOfferWebView2Gate()).toBe(false);
  });
});
