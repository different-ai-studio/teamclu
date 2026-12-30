import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

const apps = {
  getAppMainSession: vi.fn(),
  disableAppMainSession: vi.fn(),
  setAppServerActions: vi.fn(),
};

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/backend", () => ({ getBackend: () => ({ apps }) }));
vi.mock("@/lib/apps/app-session", () => ({
  enableAppMainSession: vi.fn(),
  openAppSession: vi.fn(() => Promise.resolve()),
}));
vi.mock("@/stores/apps-store", () => ({
  useAppsStore: { getState: () => ({ recordAppSession: vi.fn() }) },
}));

import { AppMainSessionRow } from "../AppMainSessionRow";

const APP = { environmentMode: "legacy", id: "app-1", name: "招聘" } as never;
const MAIN = {
  appId: "app-1",
  sessionId: "s1",
  agentActorId: "agent-1",
  enabled: true,
  dailyActionCap: 500,
  serverActionsEnabled: false,
  worktreePath: null,
  createdAt: "2026-11-29T00:00:00Z",
  updatedAt: "2026-11-29T00:00:00Z",
};

beforeEach(() => {
  apps.getAppMainSession.mockResolvedValue(MAIN);
  apps.setAppServerActions.mockResolvedValue({ ...MAIN, serverActionsEnabled: true });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  apps.setAppServerActions.mockReset();
});

describe("the server-actions switch on the main session", () => {
  it("asks before opening the agent to the app's backend, and does nothing on no", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<AppMainSessionRow app={APP} />);
    const box = (await screen.findByTestId("app-server-actions")).querySelector("input")!;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    expect(confirm).toHaveBeenCalledOnce();
    expect(apps.setAppServerActions).not.toHaveBeenCalled();
  });

  it("turns it on after yes and shows it on", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<AppMainSessionRow app={APP} />);
    const box = (await screen.findByTestId("app-server-actions")).querySelector("input")!;
    fireEvent.click(box);
    await waitFor(() => expect(apps.setAppServerActions).toHaveBeenCalledWith("app-1", true));
    await waitFor(() => expect(box.checked).toBe(true));
  });

  it("turns it off without asking", async () => {
    apps.getAppMainSession.mockResolvedValue({ ...MAIN, serverActionsEnabled: true });
    apps.setAppServerActions.mockResolvedValue({ ...MAIN, serverActionsEnabled: false });
    const confirm = vi.spyOn(window, "confirm");
    render(<AppMainSessionRow app={APP} />);
    const box = (await screen.findByTestId("app-server-actions")).querySelector("input")!;
    await waitFor(() => expect(box.checked).toBe(true));
    fireEvent.click(box);
    await waitFor(() => expect(apps.setAppServerActions).toHaveBeenCalledWith("app-1", false));
    expect(confirm).not.toHaveBeenCalled();
  });
});
