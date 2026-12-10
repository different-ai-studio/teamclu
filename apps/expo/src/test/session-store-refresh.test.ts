import { describe, expect, it, vi } from "vitest";

import { createCloudApiClient, CloudApiError } from "../lib/cloud-api/client";
import { createSessionStore, type StoredSession } from "../lib/auth/session-store";

function memoryStorage() {
  const memory = new Map<string, string>();
  return {
    getItem: async (key: string) => memory.get(key) ?? null,
    setItem: async (key: string, value: string) => void memory.set(key, value),
    removeItem: async (key: string) => void memory.delete(key),
  };
}

function response(status: number, body: unknown = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === null ? "" : JSON.stringify(body)),
  } as unknown as Response;
}

const expired: StoredSession = {
  accessToken: "old-access",
  refreshToken: "old-refresh",
  expiresAt: 1, // long expired: accessToken() must refresh
  isAnonymous: false,
  email: null,
  userId: "user-1",
};

async function storeWith(fetchImpl: typeof fetch) {
  const store = createSessionStore({ baseUrl: "https://api.test", fetchImpl, storage: memoryStorage() });
  await store.setSession(expired, { silent: true });
  return store;
}

describe("session store refresh", () => {
  it.each([400, 401])("clears the session when the refresh token is rejected (%i)", async (status) => {
    const store = await storeWith(vi.fn().mockResolvedValue(response(status, { error: { code: "missing_auth" } })));
    const listener = vi.fn();
    store.subscribe(listener);

    expect(await store.accessToken()).toBeNull();
    expect(store.current()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it.each([408, 429, 500, 502, 503])("keeps the session on a transient refresh failure (%i)", async (status) => {
    const store = await storeWith(vi.fn().mockResolvedValue(response(status)));

    expect(await store.accessToken()).toBe("old-access");
    expect(store.current()?.refreshToken).toBe("old-refresh");
  });

  it("keeps the session when the network is down", async () => {
    const store = await storeWith(vi.fn().mockRejectedValue(new TypeError("Network request failed")));

    expect(await store.accessToken()).toBe("old-access");
    expect(store.current()).not.toBeNull();
  });

  it("forceRefresh refreshes a not-yet-expired token and shares one in-flight refresh", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      response(200, { accessToken: "new-access", refreshToken: "new-refresh", expiresAt: 4_000_000_000 }),
    );
    const store = createSessionStore({ baseUrl: "https://api.test", fetchImpl, storage: memoryStorage() });
    await store.setSession({ ...expired, expiresAt: 4_000_000_000 }, { silent: true });

    const [a, b] = await Promise.all([store.forceRefresh("old-access"), store.forceRefresh("old-access")]);

    expect(a).toBe("new-access");
    expect(b).toBe("new-access");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // A request that saw the old token after the swap just uses the new one.
    expect(await store.forceRefresh("old-access")).toBe("new-access");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("cloud api client 401 retry", () => {
  it("forces one refresh on 401 and retries once with the new token", async () => {
    let token = "stale";
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response(401, { error: { code: "missing_auth", message: "expired" } }))
      .mockResolvedValueOnce(response(200, { ok: true }));
    const onUnauthorized = vi.fn(async () => {
      token = "fresh";
      return token;
    });
    const client = createCloudApiClient({
      baseUrl: "https://api.test",
      getAccessToken: async () => token,
      fetchImpl,
      onUnauthorized,
    });

    await expect(client.get("/v1/teams")).resolves.toEqual({ ok: true });
    expect(onUnauthorized).toHaveBeenCalledWith("stale");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const retryHeaders = (fetchImpl.mock.calls[1][1] as { headers: Record<string, string> }).headers;
    expect(retryHeaders.Authorization).toBe("Bearer fresh");
  });

  it("reports the 401 when there is no newer token, without a second request", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response(401, { error: { code: "missing_auth", message: "nope" } }));
    const client = createCloudApiClient({
      baseUrl: "https://api.test",
      getAccessToken: async () => "stale",
      fetchImpl,
      onUnauthorized: async () => null,
    });

    const error = await client.get("/v1/teams").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CloudApiError);
    expect((error as CloudApiError).status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries only once even if the retry is also refused", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response(401, { error: { code: "missing_auth" } }));
    let n = 0;
    const client = createCloudApiClient({
      baseUrl: "https://api.test",
      getAccessToken: async () => "stale",
      fetchImpl,
      onUnauthorized: async () => `fresh-${++n}`,
    });

    await expect(client.get("/v1/teams")).rejects.toBeInstanceOf(CloudApiError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
