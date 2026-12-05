import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string, options?: Record<string, unknown>) => {
      let text = fallback ?? key;
      if (options) {
        for (const [name, value] of Object.entries(options)) {
          text = text.replaceAll(`{{${name}}}`, String(value));
        }
      }
      return text;
    },
  }),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

import { WEBVIEW2_GATE_FORCE_KEY } from "@/lib/auth/webview2-runtime";
import { useOnboardingStore } from "@/stores/onboarding";
import { WebView2UpdateScreen } from "../WebView2UpdateScreen";

describe("WebView2UpdateScreen", () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockImplementation(async (command: string) => {
      if (command === "webview2_runtime_status") {
        return { version: "109.0.1518.78", outdated: true };
      }
      if (command === "webview2_download_bootstrapper") return null;
      if (command === "webview2_install_bootstrapper") return "131.0.2903.112";
      return null;
    });
  });

  it("returns to language selection when setup is run again", () => {
    useOnboardingStore.getState().markLanguageAck();
    const reload = vi.fn();
    Object.defineProperty(window, "location", {
      value: { reload },
      writable: true,
      configurable: true,
    });
    render(<WebView2UpdateScreen onPassed={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Run setup again" }));
    expect(useOnboardingStore.getState().languageAck).toBe(false);
    expect(reload).toHaveBeenCalled();
  });

  it("shows the installed version and the required line before download", async () => {
    render(<WebView2UpdateScreen onPassed={vi.fn()} />);
    expect(screen.getByTestId("webview2-update")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Update a component on this computer first" })).toBeInTheDocument();
    expect(await screen.findAllByText("109.0.1518.78")).not.toHaveLength(0);
    expect(screen.getByText("120.0.0.0 or newer")).toBeInTheDocument();
  });

  it("downloads, then asks Windows to install", async () => {
    render(<WebView2UpdateScreen onPassed={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Start update" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("webview2_download_bootstrapper"));
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("webview2_install_bootstrapper"));
    expect(await screen.findByRole("heading", { name: "Updated to 131.0.2903.112" })).toBeInTheDocument();
  });

  it("keeps the user on the page when the install does not raise the runtime", async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === "webview2_runtime_status") {
        return { version: "109.0.1518.78", outdated: true };
      }
      if (command === "webview2_download_bootstrapper") return null;
      throw "still-outdated";
    });
    render(<WebView2UpdateScreen onPassed={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Start update" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("heading", { name: "Installation did not finish" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open Microsoft's official installer" })).toBeInTheDocument();
  });

  it("still installs when previewing a runtime that is already new enough, and does not restart", async () => {
    localStorage.setItem(WEBVIEW2_GATE_FORCE_KEY, "1");
    invoke.mockImplementation(async (command: string) => {
      if (command === "webview2_runtime_status") {
        return { version: "131.0.2903.112", outdated: false };
      }
      if (command === "webview2_download_bootstrapper") return null;
      if (command === "webview2_install_bootstrapper") return "131.0.2903.112";
      throw new Error(`unexpected ${command}`);
    });
    const onPassed = vi.fn();
    render(<WebView2UpdateScreen onPassed={onPassed} />);
    expect(await screen.findByText("131.0.2903.112")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Start update" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("webview2_install_bootstrapper"));
    await waitFor(() => expect(onPassed).toHaveBeenCalled());
    expect(invoke).not.toHaveBeenCalledWith("restart_app");
    localStorage.removeItem(WEBVIEW2_GATE_FORCE_KEY);
  });

  it("leaves the page when a recheck finds a new enough runtime", async () => {
    const onPassed = vi.fn();
    invoke.mockImplementation(async (command: string) => {
      if (command === "webview2_runtime_status") {
        return { version: "131.0.2903.112", outdated: false };
      }
      return null;
    });
    render(<WebView2UpdateScreen onPassed={onPassed} />);
    fireEvent.click(await screen.findByRole("button", { name: "I already installed it. Check again" }));
    await waitFor(() => expect(onPassed).toHaveBeenCalled());
  });
});
