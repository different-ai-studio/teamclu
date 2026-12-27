import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useMqttReconnectStore } from "@/stores/mqtt-reconnect";
import { useSessionMessageStore } from "@/stores/session-message-store";
import { SessionHistoryLoader } from "../SessionHistoryLoader";

const { load, sync, refreshList, selection, e2e } = vi.hoisted(() => ({
  load: vi.fn(),
  sync: vi.fn(),
  refreshList: vi.fn(),
  selection: vi.fn(),
  e2e: vi.fn(),
}));
vi.mock("@/lib/config/platform", () => ({ isChromeExtension: () => false }));
vi.mock("@/lib/utils", () => ({ isTauri: () => true }));
vi.mock("@/lib/backend", () => ({ getBackend: vi.fn() }));
vi.mock("@/lib/cache/local-cache", () => ({ loadMessagesForSession: load }));
vi.mock("@/lib/sync/message-sync", () => ({ syncMessagesForSession: sync }));
vi.mock("@/lib/e2e/v2-control-active", () => ({ isV2E2EControlActive: e2e }));
vi.mock("@/stores/workspace", () => ({ useWorkspaceStore: () => null }));
vi.mock("@/stores/session-selection-store", () => ({ useSessionSelectionStore: selection }));
vi.mock("@/stores/session-list-store", () => ({
  useSessionListStore: { getState: () => ({ rows: [{ id: "s", team_id: "t" }], refreshAfterInvalidation: refreshList }) },
}));

beforeEach(() => {
  vi.clearAllMocks();
  selection.mockReturnValue("s");
  e2e.mockReturnValue(false);
  useMqttReconnectStore.setState({ desktopReadyRevision: 0 });
});

it("refreshes the list on each new Desktop readiness even with no open session", () => {
  selection.mockReturnValue(null);
  useMqttReconnectStore.setState({ desktopReadyRevision: 2 });
  render(<SessionHistoryLoader />);
  act(() => useMqttReconnectStore.getState().setConnected(true));
  expect(refreshList).not.toHaveBeenCalled();
  act(() => useMqttReconnectStore.setState({ desktopReadyRevision: 3 }));
  expect(refreshList).toHaveBeenCalledTimes(1);
  act(() => useMqttReconnectStore.setState({ desktopReadyRevision: 4 }));
  expect(refreshList).toHaveBeenCalledTimes(2);
  expect(sync).not.toHaveBeenCalled();
});

it("leaves seeded E2E lists alone", () => {
  e2e.mockReturnValue(true);
  render(<SessionHistoryLoader />);
  act(() => useMqttReconnectStore.setState({ desktopReadyRevision: 1 }));
  expect(refreshList).not.toHaveBeenCalled();
});

it("recovers durable messages on Desktop readiness without waiting for another live event", async () => {
  const row = { id: "missed", teamId: "t", sessionId: "s", kind: "text", content: "offline",
    createdAt: "2026-12-25T00:00:00Z", origin: "cloud_api" };
  load.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValue([row]);
  sync.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
  render(<SessionHistoryLoader />);
  await waitFor(() => expect(sync).toHaveBeenCalledTimes(1));
  act(() => useMqttReconnectStore.getState().setConnected(true));
  expect(sync).toHaveBeenCalledTimes(1);
  act(() => useMqttReconnectStore.setState({ desktopReadyRevision: 1 }));
  await waitFor(() => expect(useSessionMessageStore.getState().messages.s?.[0]?.messageId).toBe("missed"));
  expect(refreshList).toHaveBeenCalledTimes(1);
  expect(sync).toHaveBeenLastCalledWith("s", "t", { full: false });
});
