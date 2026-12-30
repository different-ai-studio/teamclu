import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCloudApiClient } from "@/lib/backend/cloud-api/http";

const sessionMocks = vi.hoisted(() => ({
  accessToken: "token-a",
  getFreshAccessToken: vi.fn(async () => sessionMocks.accessToken),
  refreshSession: vi.fn(async () => {
    sessionMocks.accessToken = "token-b";
    return {
      access_token: "token-b",
      refresh_token: "rt",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: { id: "user-1" },
    };
  }),
}));

vi.mock("@/lib/auth/session-store", () => ({
  getFreshAccessToken: sessionMocks.getFreshAccessToken,
  refreshSession: sessionMocks.refreshSession,
}));

describe("createCloudApiClient auth recovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionMocks.accessToken = "token-a";
    sessionMocks.getFreshAccessToken.mockImplementation(async () => sessionMocks.accessToken);
  });

  it("retries once after refreshing when the first response is 401", async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
      if (auth === "Bearer token-a") {
        return new Response(
          JSON.stringify({ error: { code: "unauthorized", message: "JWT expired" } }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const client = createCloudApiClient({
      baseUrl: "https://fc.example.com",
      auth: { getSession: async () => null },
      fetchImpl,
    });

    await expect(client.get<{ ok: boolean }>("/v1/sync/actor-directory?teamId=t1")).resolves.toEqual({
      ok: true,
    });
    expect(sessionMocks.refreshSession).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("surfaces 401 when refresh also fails", async () => {
    sessionMocks.refreshSession.mockRejectedValueOnce(new Error("refresh dead"));
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({ error: { code: "unauthorized", message: "JWT expired" } }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      ),
    );

    const client = createCloudApiClient({
      baseUrl: "https://fc.example.com",
      auth: { getSession: async () => null },
      fetchImpl,
    });

    await expect(client.get("/v1/teams")).rejects.toMatchObject({ status: 401, message: "JWT expired" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("sends a preflight cancellation token in the DELETE body, not the URL", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ cancelled: true }), {
      headers: { "Content-Type": "application/json" },
    }));
    const client = createCloudApiClient({ baseUrl: "https://fc.example.com", auth: { getSession: async () => null }, fetchImpl });
    await client.delete("/v1/apps/app-1/deploy/preflight", { body: { deployToken: "attempt-token" } });
    expect(fetchImpl).toHaveBeenCalledWith("https://fc.example.com/v1/apps/app-1/deploy/preflight", expect.objectContaining({
      method: "DELETE", body: JSON.stringify({ deployToken: "attempt-token" }),
    }));
  });
});

describe("createCloudApiClient step-up", () => {
  const stepUpResponse = () =>
    new Response(JSON.stringify({ error: { code: "step_up_required", message: "Verify your email again" } }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });

  it("asks for a step-up once and retries the request after verification", async () => {
    const { setStepUpHandler } = await import("@/lib/backend/cloud-api/http");
    const handler = vi.fn(async () => true);
    setStepUpHandler(handler);
    let calls = 0;
    const fetchImpl = vi.fn(async () => (++calls === 1 ? stepUpResponse() : new Response(JSON.stringify({ ok: true }))));
    const client = createCloudApiClient({ baseUrl: "https://fc.example.com", auth: { getSession: async () => null }, fetchImpl });
    await expect(client.put("/v1/teams/t/members/a/roles", { roleIds: [] })).resolves.toEqual({ ok: true });
    expect(handler).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    setStepUpHandler(null);
  });

  it("surfaces step_up_required when the user cancels", async () => {
    const { setStepUpHandler, CloudApiError } = await import("@/lib/backend/cloud-api/http");
    setStepUpHandler(async () => false);
    const fetchImpl = vi.fn(async () => stepUpResponse());
    const client = createCloudApiClient({ baseUrl: "https://fc.example.com", auth: { getSession: async () => null }, fetchImpl });
    await expect(client.delete("/v1/teams/t/sso/wecom")).rejects.toBeInstanceOf(CloudApiError);
    expect(fetchImpl).toHaveBeenCalledOnce();
    setStepUpHandler(null);
  });
});

describe("createCloudApiClient postRaw abort and timeout", () => {
  it("aborts postRaw when the caller signal fires", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });

    const client = createCloudApiClient({
      baseUrl: "https://fc.example.com",
      auth: { getSession: async () => null },
      fetchImpl,
    });

    const pending = client.postRaw("/v1/attachments?path=a", new Uint8Array(4), {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects with upload_timeout when postRaw exceeds timeoutMs", async () => {
    const { CloudApiError } = await import("@/lib/backend/cloud-api/http");
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });

    const client = createCloudApiClient({
      baseUrl: "https://fc.example.com",
      auth: { getSession: async () => null },
      fetchImpl,
    });

    await expect(
      client.postRaw("/v1/attachments?path=a", new Uint8Array(4), { timeoutMs: 25 }),
    ).rejects.toMatchObject({
      name: CloudApiError.name,
      status: 408,
      code: "upload_timeout",
    });
  });
});
