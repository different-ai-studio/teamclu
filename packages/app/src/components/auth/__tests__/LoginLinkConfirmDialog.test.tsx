import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import {
  LoginLinkConfirmDialog,
  resetHandledLoginUrlsForTests,
} from "@/components/auth/LoginLinkConfirmDialog";
import {
  requestLoginLinkConfirmation,
  resetLoginLinkConfirmationForTests,
} from "@/lib/auth/login-link-confirmation";
import { LoginLinkHttpError } from "@/lib/auth/login-link";

const previewMock = vi.fn();
const signInWithHandoffCodeMock = vi.fn();
let currentSession: { user: { id: string; email?: string } } | null = null;

vi.mock("@tauri-apps/plugin-deep-link", () => ({
  getCurrent: vi.fn().mockResolvedValue(null),
  onOpenUrl: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("@/lib/utils", async () => {
  const actual = await vi.importActual<typeof import("@/lib/utils")>("@/lib/utils");
  return { ...actual, isTauri: () => false };
});

vi.mock("@/lib/config/server-config", () => ({
  setCloudApiUrlOverride: vi.fn(),
  getEffectiveServerConfigSync: () => ({ cloudApiUrl: "https://api.teamclu.cn" }),
}));

vi.mock("@/lib/auth/login-link", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth/login-link")>("@/lib/auth/login-link");
  return {
    ...actual,
    previewLoginHandoff: (...args: unknown[]) => previewMock(...args),
  };
});

vi.mock("@/stores/auth-store", () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({
      session: currentSession,
      signInWithHandoffCode: (...args: unknown[]) => signInWithHandoffCodeMock(...args),
    }),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string, vars?: Record<string, string>) => {
      if (!fallback) return _key;
      if (!vars) return fallback;
      return Object.entries(vars).reduce(
        (acc, [k, v]) => acc.replaceAll(`{{${k}}}`, v),
        fallback,
      );
    },
  }),
}));

describe("LoginLinkConfirmDialog", () => {
  beforeEach(() => {
    resetLoginLinkConfirmationForTests();
    resetHandledLoginUrlsForTests();
    previewMock.mockReset();
    signInWithHandoffCodeMock.mockReset();
    currentSession = null;
  });

  it("shows preview metadata and redeems on confirmation", async () => {
    previewMock.mockResolvedValue({
      provider: "betly",
      orgName: "Banana Climbing",
      displayName: "Alice",
      role: "owner",
      willProvisionOrg: true,
      expiresAt: "2026-12-24T09:10:00.000Z",
    });
    signInWithHandoffCodeMock.mockResolvedValue({ ok: true });

    render(<LoginLinkConfirmDialog />);
    requestLoginLinkConfirmation({ code: "code-123", cloudApiUrl: null });

    expect(await screen.findByText("Banana Climbing")).toBeTruthy();
    expect(screen.getByText("Alice")).toBeTruthy();
    expect(screen.getByText(/First sign-in will create a TeamClu workspace/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(signInWithHandoffCodeMock).toHaveBeenCalledWith("code-123");
    });
  });

  it("shows account switch warning when already signed in", async () => {
    currentSession = { user: { id: "u1", email: "old@example.com" } };
    previewMock.mockResolvedValue({
      provider: "betly",
      orgName: "Banana Climbing",
      displayName: "Bob",
      role: "member",
      willProvisionOrg: false,
      expiresAt: "2026-12-24T09:10:00.000Z",
    });

    render(<LoginLinkConfirmDialog />);
    requestLoginLinkConfirmation({ code: "code-456", cloudApiUrl: null });

    expect(await screen.findByText(/old@example.com/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Switch account" })).toBeTruthy();
  });

  it("disables confirmation and displays expired error when preview returns 410", async () => {
    previewMock.mockRejectedValue(
      new LoginLinkHttpError(410, "handoff_expired", "expired"),
    );

    render(<LoginLinkConfirmDialog />);
    requestLoginLinkConfirmation({ code: "stale-code", cloudApiUrl: null });

    expect(await screen.findByText(/This login link has expired/)).toBeTruthy();
    const confirmBtn = screen.getByRole("button", { name: "Sign in" }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
  });
});
