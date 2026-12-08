import { describe, expect, it, vi } from "vitest";

import { withTimeout } from "../features/onboarding/account-cleanup";
import { clearAccountData } from "../lib/db/local-cache";
import { createPushTokenApi } from "../features/notifications/push-token-api";

describe("account cleanup", () => {
  it("withTimeout gives up on a hung request instead of blocking sign-out", async () => {
    vi.useFakeTimers();
    let settled = false;
    const done = withTimeout(new Promise(() => {}), 3_000).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(settled).toBe(true);
    vi.useRealTimers();
  });

  it("withTimeout swallows a rejection", async () => {
    await expect(withTimeout(Promise.reject(new Error("500")), 1_000)).resolves.toBeUndefined();
  });

  it("clearAccountData empties every account-scoped table, including the outbox", async () => {
    const statements: string[] = [];
    const db = {
      runAsync: vi.fn(async (sql: string) => void statements.push(sql.trim())),
      getAllAsync: vi.fn(),
      getFirstAsync: vi.fn(),
      execAsync: vi.fn(async (sql: string) => void statements.push(sql.trim())),
      withTransactionAsync: vi.fn(async (task: () => Promise<void>) => task()),
    };
    await clearAccountData(db as never);
    const deleted = statements.filter((sql) => sql.startsWith("DELETE FROM")).map((sql) => sql.split(" ")[2]);
    expect(deleted).toEqual(
      expect.arrayContaining(["cached_sessions", "cached_messages", "streaming_snapshots", "outbox", "connected_agents"]),
    );
  });

  it("revoke calls DELETE /v1/devices/push-token with the device id", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 204, text: async () => "" });
    const api = createPushTokenApi({ getAccessToken: async () => "jwt", baseUrl: "https://api.test", fetchImpl });

    await api.revoke({ deviceId: "expo-123" });

    const [url, init] = fetchImpl.mock.calls[0] as [string, { method: string }];
    expect(url).toBe("https://api.test/v1/devices/push-token?deviceId=expo-123");
    expect(init.method).toBe("DELETE");
  });
});
