import { describe, expect, it } from "vitest";
import { createApprovalsModule } from "../approvals";
import type { CloudApiClient } from "../http";

function fakeClient(handler: (method: string, path: string, body?: unknown) => unknown): CloudApiClient {
  return {
    get: async (path) => handler("GET", path) as never,
    post: async (path, body) => handler("POST", path, body) as never,
    patch: async (path, body) => handler("PATCH", path, body) as never,
    put: async (path, body) => handler("PUT", path, body) as never,
    delete: async (path) => handler("DELETE", path) as never,
    postRaw: async () => {
      throw new Error("unused");
    },
    getRaw: async () => {
      throw new Error("unused");
    },
  };
}

describe("approvals Cloud API client", () => {
  it("lists connections and pending requests for the current team", async () => {
    const calls: string[] = [];
    const api = createApprovalsModule(
      fakeClient((method, path) => {
        calls.push(`${method} ${path}`);
        if (path.endsWith("/approval-connections")) return { items: [{ id: "c1", name: "客户系统" }] };
        if (path.includes("view=to_approve")) return { items: [{ id: "r1", status: "pending" }] };
        return { items: [] };
      }),
    );
    expect(await api.listConnections("team 1")).toEqual([{ id: "c1", name: "客户系统" }]);
    expect(await api.listRequests("team 1", "to_approve")).toEqual([{ id: "r1", status: "pending" }]);
    expect(calls).toEqual([
      "GET /v1/teams/team%201/approval-connections",
      "GET /v1/teams/team%201/approval-requests?view=to_approve",
    ]);
  });

  it("approves and rejects through the human decision endpoints", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const api = createApprovalsModule(
      fakeClient((method, path, body) => {
        calls.push({ method, path, body });
        return { id: "r1", status: method === "POST" && path.endsWith("/reject") ? "rejected" : "succeeded" };
      }),
    );
    expect((await api.approve("t1", "r1", "ok")).status).toBe("succeeded");
    expect((await api.reject("t1", "r1", "no")).status).toBe("rejected");
    expect(calls).toEqual([
      { method: "POST", path: "/v1/teams/t1/approval-requests/r1/approve", body: { note: "ok" } },
      { method: "POST", path: "/v1/teams/t1/approval-requests/r1/reject", body: { note: "no" } },
    ]);
  });

  it("creates a token connection, then sets its approvers and replaces its key on their own endpoints", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const api = createApprovalsModule(
      fakeClient((method, path, body) => {
        calls.push({ method, path, body });
        return { id: "c 1", mode: "token", signingKeyId: "k_1" };
      }),
    );
    expect((await api.createConnection("t1", { mode: "token", name: "crm", baseUrl: "https://crm.example.com" })).mode).toBe("token");
    await api.putConnectionApprovers("t1", "c 1", ["r1"]);
    await api.rotateConnectionKey("t1", "c 1");
    expect(calls).toEqual([
      { method: "POST", path: "/v1/teams/t1/approval-connections", body: { mode: "token", name: "crm", baseUrl: "https://crm.example.com" } },
      { method: "PUT", path: "/v1/teams/t1/approval-connections/c%201/approvers", body: { roleIds: ["r1"] } },
      { method: "POST", path: "/v1/teams/t1/approval-connections/c%201/rotate-key", body: {} },
    ]);
  });
});
