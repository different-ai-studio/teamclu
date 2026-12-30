import { describe, expect, it, vi } from "vitest";
import { createAppsModule } from "@/lib/backend/cloud-api/apps";
import { CloudApiError, type CloudApiClient } from "@/lib/backend/cloud-api/http";

function clientWithPatch(patch: (path: string, body: unknown) => Promise<unknown>): CloudApiClient {
  return { patch: vi.fn(patch) } as unknown as CloudApiClient;
}

describe("apps module · setAppType", () => {
  it("PATCHes only the type onto the app", async () => {
    const row = { id: "app 1", type: "slides", typePendingRedeploy: true };
    const client = clientWithPatch(async () => row);
    const out = await createAppsModule(client).setAppType("app 1", "slides");

    expect(client.patch).toHaveBeenCalledWith("/v1/apps/app%201", { type: "slides" });
    expect(out).toBe(row);
  });

  it("reads a 404 as not permitted rather than throwing", async () => {
    // A caller without admin and a missing app get the same 404; the store
    // turns null into a sentence, a throw would surface the raw message.
    const client = clientWithPatch(async () => {
      throw new CloudApiError(404, "not_found", "app not found", null);
    });
    await expect(createAppsModule(client).setAppType("app-1", "data_app")).resolves.toBeNull();
  });

  it("lets every other failure through", async () => {
    const client = clientWithPatch(async () => {
      throw new CloudApiError(400, "invalid_type", "type must be one of …", null);
    });
    await expect(createAppsModule(client).setAppType("app-1", "static_web")).rejects.toThrow(
      "type must be one of",
    );
  });
});


describe("apps module · auth-info", () => {
 it("returns the full catalog/config response using encoded app ID", async () => {
  const info = {appId:"app 1", teamId:"team", organization:{id:"org",name:"Org"},roleScope:"organization",roles:[{id:"r",code:"reviewer",name:"Reviewer",status:"active"}],authMode:"platform",authScope:"paths",authAudience:"org",authRules:[{path:"/staff",auth:"required",audience:"org"}],effectivePolicies:[],organizationStatus:"configured"};
  const client = {get:vi.fn(async()=>info)} as unknown as CloudApiClient;
  expect(await createAppsModule(client).getAppAuthInfo("app 1")).toEqual(info);
  expect(client.get).toHaveBeenCalledWith("/v1/apps/app%201/auth-info");
 });
 for (const status of [403,404,503]) it(`propagates ${status}`,async()=>{
  const error = new CloudApiError(status,"unavailable","failed",null);
  const client={get:vi.fn(async()=>{throw error;})} as unknown as CloudApiClient;
  await expect(createAppsModule(client).getAppAuthInfo("app")).rejects.toBe(error);
 });
});

describe('apps module · undeploy',()=>{
 it('returns accepted operation without declaring completion',async()=>{
  const result={app:{id:'a',fcStatus:'uninstalling'},operation:{id:'op',status:'pending'}};
  const client={post:vi.fn(async()=>result)} as unknown as CloudApiClient;
  expect(await createAppsModule(client).undeployApp('app 1')).toEqual(result);
  expect(client.post).toHaveBeenCalledWith('/v1/apps/app%201/undeploy',{});
 });
});

describe("apps module · listApps", () => {
  it("follows nextCursor to the last page", async () => {
    const get = vi.fn(async (path: string) => {
      const cursor = new URL(path, "http://x").searchParams.get("cursor");
      if (!cursor) return { items: [{ id: "a1" }, { id: "a2" }], nextCursor: "c1" };
      if (cursor === "c1") return { items: [{ id: "a3" }], nextCursor: null };
      throw new Error(`unexpected cursor ${cursor}`);
    });
    const out = await createAppsModule({ get } as unknown as CloudApiClient).listApps("team 1");
    expect(out.map((a) => a.id)).toEqual(["a1", "a2", "a3"]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[0][0]).toBe("/v1/apps?teamId=team+1&limit=100");
    expect(get.mock.calls[1][0]).toBe("/v1/apps?teamId=team+1&limit=100&cursor=c1");
  });

  it("stops after one page on a server that does not page", async () => {
    const get = vi.fn(async () => ({ items: [{ id: "a1" }] }));
    const out = await createAppsModule({ get } as unknown as CloudApiClient).listApps("team-1");
    expect(out.map((a) => a.id)).toEqual(["a1"]);
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe("apps module · SQL workbench", () => {
  it("uses app-scoped endpoints and sends SQL only in the POST body", async () => {
    const operationId = "dfdbb03c-2bf8-4bea-92e9-e4bf6e20f456";
    const input = { operationId, mode: "query" as const, sql: "select 1" };
    const result = { mode: "query", columns: ["?column?"], rows: [["1"]], elapsedMs: 1, truncated: false };
    const accepted = { accepted: true };
    const details = { table: { name: "order/items" }, indexes: [] };
    const get = vi.fn(async () => details);
    const post = vi.fn().mockResolvedValueOnce(result).mockResolvedValueOnce(accepted);
    const apps = createAppsModule({ get, post } as unknown as CloudApiClient);

    await expect(apps.runAppDataSql("app 1", input)).resolves.toBe(result);
    expect(post).toHaveBeenNthCalledWith(1, "/v1/apps/app%201/data/sql", input);
    await expect(apps.cancelAppDataSql("app 1", operationId)).resolves.toBe(accepted);
    expect(post).toHaveBeenNthCalledWith(2, `/v1/apps/app%201/data/sql/${operationId}/cancel`, {});
    await expect(apps.getAppDataTableDetails("app 1", "order/items")).resolves.toBe(details);
    expect(get).toHaveBeenCalledWith("/v1/apps/app%201/data/tables/order%2Fitems/details");
  });
});

it("a1_entry keeps legacy list, detail and session requests app-scoped despite changed defaults", async () => {
  const id = "51edce8f-2222-4333-8444-555555555555";
  const row = { id, publicUrl: "https://report-51edce8f.apps.test", authMode: "none", authModePendingRedeploy: true,
    defaultEnvironmentId: "00000000-0000-4000-8000-000000000002",
    defaultWorkEnvironmentId: "00000000-0000-4000-8000-000000000003" };
  const get = vi.fn().mockResolvedValueOnce({ items: [row] }).mockResolvedValueOnce(row)
    .mockResolvedValueOnce({ items: [{ id: "session-1", appId: id }] });
  const api = createAppsModule({ get } as unknown as CloudApiClient);
  expect(await api.listApps("team")).toEqual([{ id, environmentMode: "unknown" }]);
  expect(await api.getApp(id)).toEqual(row);
  expect(await api.listAppSessions(id)).toEqual([{ id: "session-1", appId: id }]);
  expect(get.mock.calls).toEqual([["/v1/apps?teamId=team&limit=100"], [`/v1/apps/${id}`], [`/v1/apps/${id}/sessions`]]);
});

it("skips origin readback only for explicit lightweight detail reads", async () => {
  const get = vi.fn();
  const api = createAppsModule({ get } as unknown as CloudApiClient);
  await api.getApp("a/b", { includeOriginSecurity: false });
  await api.getApp("a/b");
  expect(get.mock.calls).toEqual([
    ["/v1/apps/a%2Fb?includeOriginSecurity=false"],
    ["/v1/apps/a%2Fb"],
  ]);
});

it("reads pilot overrides and sends only the selected level and exact revision to the targeted path", async () => {
  const revision = "9007199254740993";
  const get = vi.fn().mockResolvedValueOnce({ items: [{ bindingRevision: revision }] })
    .mockRejectedValueOnce(new CloudApiError(404, "not_found", "not in pilot", null));
  const put = vi.fn().mockRejectedValue(new CloudApiError(409, "app_environment_conflict", "stale", null));
  const apps = createAppsModule({ get, put } as unknown as CloudApiClient);
  const rows = await apps.listAppEnvironmentPermissions("app 1");
  expect(get).toHaveBeenCalledWith("/v1/apps/app%201/environment-permissions");
  await expect(apps.setAppEnvironmentPermission("app 1", "env/1", "member 1", "none", rows[0]!.bindingRevision))
    .rejects.toMatchObject({ status: 409 });
  expect(put).toHaveBeenCalledWith("/v1/apps/app%201/environments/env%2F1/permissions/member%201",
    { level: "none", expectedRevision: revision });
  await expect(apps.listAppEnvironmentPermissions("app 2")).rejects.toMatchObject({ status: 404 });
});

describe("explicit app environment targets", () => {
  const appId = "10000000-0000-4000-8000-000000000001";
  const appEnvironmentId = "30000000-0000-4000-8000-000000000003";
  const item = { appEnvironmentId, code: "test", name: "Test", branch: null,
    bindingRevision: "9007199254740993", lifecycle: "active" };
  const page = { items: [item], defaultEnvironmentId: null, defaultWorkEnvironmentId: null };

  it("preserves hidden defaults, app ownership and decimal revisions", async () => {
    const get = vi.fn().mockResolvedValueOnce({ appId, ...page })
      .mockResolvedValueOnce({ appId: appEnvironmentId, ...page })
      .mockResolvedValueOnce({ appId, ...page, items: [{ ...item, bindingRevision: 1 }] })
      .mockResolvedValueOnce({ appId, ...page, defaultWorkEnvironmentId: appId })
      .mockResolvedValueOnce(page);
    const api = createAppsModule({ get } as unknown as CloudApiClient);
    expect(await api.listAppEnvironments(appId)).toEqual(page);
    expect(get).toHaveBeenCalledWith(`/v1/apps/${appId}/environments`);
    for (let i = 0; i < 4; i++) await expect(api.listAppEnvironments(appId)).rejects.toThrow();
  });

  it("rejects mismatched and old details and never retries a 404 without a target", async () => {
    const row = { id: appId, appEnvironmentId, environmentMode: "multi" };
    const get = vi.fn().mockResolvedValueOnce(row).mockResolvedValueOnce({ id: appId })
      .mockResolvedValueOnce({ ...row, id: appEnvironmentId }).mockResolvedValueOnce({ ...row, appEnvironmentId: appId })
      .mockRejectedValueOnce(new CloudApiError(404, "not_found", "missing", null));
    const api = createAppsModule({ get } as unknown as CloudApiClient);
    const read = () => api.getApp(appId, { appEnvironmentId, includeOriginSecurity: false });
    expect(await read()).toEqual(row);
    for (let i = 0; i < 3; i++) await expect(read()).rejects.toThrow();
    await expect(read()).resolves.toBeNull();
    expect(get.mock.calls).toEqual(Array(5).fill([`/v1/apps/${appId}?includeOriginSecurity=false&appEnvironmentId=${appEnvironmentId}`]));
  });

  it.each([403, 404, 409])("never falls back from an unavailable environment list (%i)", async status => {
    const error = new CloudApiError(status, "unavailable", "failed", null);
    const get = vi.fn().mockRejectedValue(error);
    const api = createAppsModule({ get } as unknown as CloudApiClient);
    await expect(api.listAppEnvironments(appId)).rejects.toBe(error);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("treats missing or future capabilities as unknown and rejects competing selectors", async () => {
    const { environmentMode, appEnvironmentQuery } = await import("@/lib/apps/environment-target");
    for (const value of [undefined, "future", null]) expect(environmentMode(value)).toBe("unknown");
    for (const value of ["legacy", "multi", "pilot"]) expect(environmentMode(value)).toBe(value);
    for (const key of ["appEnvironmentId", "environmentId", "gatewayEnvironmentId"]) {
      expect(() => appEnvironmentQuery({ appId, appEnvironmentId }, new URLSearchParams({ [key]: appId }))).toThrow();
    }
  });
});

it("retains multi app capabilities without exposing a runtime before selection", async () => {
  const row = { id: "a", environmentMode: "multi", environmentCapabilities: { canManageEnvironments: true } };
  const get = vi.fn().mockResolvedValue({ items: [{ ...row, fcEndpoint: "hidden" }] });
  const [item] = await createAppsModule({ get } as unknown as CloudApiClient).listApps("team");
  expect(item).toMatchObject(row);
  if (item.environmentMode === "multi") {
    // @ts-expect-error a summary has no verified runtime endpoint
    expect(item.fcEndpoint).toBeUndefined();
  }
});

it("reads the exact environment Git head once and never falls back to legacy", async () => {
  const appId = "11111111-1111-4111-8111-111111111111";
  const appEnvironmentId = "22222222-2222-4222-8222-222222222222";
  const get = vi.fn().mockRejectedValue(new CloudApiError(404, "not_found", "unavailable", null));
  const apps = createAppsModule({ get } as unknown as CloudApiClient);
  expect(await apps.getGitHead(appId, { appEnvironmentId })).toBeNull();
  expect(get).toHaveBeenCalledWith(`/v1/apps/${appId}/git-head?appEnvironmentId=${appEnvironmentId}`);
  await expect(apps.getGitHead(appId, { appEnvironmentId: "" })).rejects.toThrow();
  expect(get).toHaveBeenCalledTimes(1);
});

it("requires a matching target on the deployment page and every attempt, including the serving row",async()=>{
  const target={appId:"10000000-0000-4000-8000-000000000001",appEnvironmentId:"20000000-0000-4000-8000-000000000002"};
  const cursor="30000000-0000-4000-8000-000000000003";
  const page={...target,items:[],servingAttempt:null,name:"Test",branch:null,bindingRevision:"1",nextCursor:null};
  const get=vi.fn().mockResolvedValueOnce(page).mockResolvedValueOnce({...page,appId:cursor})
    .mockResolvedValueOnce({...page,items:[{appEnvironmentId:cursor}]})
    .mockResolvedValueOnce({...page,servingAttempt:{appEnvironmentId:cursor}});
  const api=createAppsModule({get} as unknown as CloudApiClient);
  expect(await api.listEnvironmentDeployments(target,cursor)).toEqual(page);
  expect(get).toHaveBeenCalledWith(`/v1/apps/${target.appId}/environments/${target.appEnvironmentId}/deployments?cursor=${cursor}`);
  for(let i=0;i<3;i++) await expect(api.listEnvironmentDeployments(target)).rejects.toThrow();
});

describe("apps module · environment rollback", () => {
  const target = { appId: crypto.randomUUID(), appEnvironmentId: crypto.randomUUID() };
  const deploymentId = crypto.randomUUID();
  const path = `/v1/apps/${target.appId}/environments/${target.appEnvironmentId}/deployments/${deploymentId}`;
  const expected = { expectedGeneration: "9007199254740993", previewDigest: "f".repeat(64), expectedServingId: crypto.randomUUID() };
  const body = { ...expected, requestId: crypto.randomUUID(), reason: "regression" };
  const receipt = { operationId: crypto.randomUUID(), generation: "9007199254740994", from: "31", to: "20",
    servingDeploymentId: deploymentId, observedAt: new Date().toISOString() };

  it("pins both POSTs to one environment and sends only confirmation fields", async () => {
    const preview = { ...expected, allowed: true, reasonCodes: [] };
    const post = vi.fn().mockResolvedValueOnce(preview).mockResolvedValueOnce(receipt);
    const apps = createAppsModule({ post } as unknown as CloudApiClient);
    expect(await apps.previewEnvironmentRollback(target, deploymentId)).toEqual(preview);
    expect(await apps.rollbackEnvironmentDeployment(target, { ...preview, ...body, deploymentId })).toEqual(receipt);
    expect(post.mock.calls).toEqual([[path + "/rollback-preview", {}], [path + "/rollback", body]]);
  });

  it("fails closed on unsafe paths, ambiguous previews or mismatched receipts", async () => {
    const post = vi.fn().mockResolvedValueOnce({ ...expected, allowed: true, reasonCodes: ["ledger_changed"] })
      .mockResolvedValueOnce({ ...receipt, servingDeploymentId: crypto.randomUUID() });
    const apps = createAppsModule({ post } as unknown as CloudApiClient);
    await expect(apps.previewEnvironmentRollback(target, "..")).rejects.toThrow();
    await expect(apps.rollbackEnvironmentDeployment(target, { ...body, deploymentId: "../other" })).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
    await expect(apps.previewEnvironmentRollback(target, deploymentId)).rejects.toThrow();
    await expect(apps.rollbackEnvironmentDeployment(target, { ...body, deploymentId })).rejects.toThrow();
  });
});
