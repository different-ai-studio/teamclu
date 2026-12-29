import { isDeepStrictEqual } from "node:util";
import { DEV_KONG_ADMIN_ORIGIN as origin } from "../app-api/direct-kong-admin.js";
import { createKongAdminAdapter } from "../app-api/kong-admin.js";
import type { RegistryTarget } from "../app-api/kong-registry.js";
import { verifyKongSnapshot, type ApprovedKongSnapshot, type KongPublicationAdmin } from "../app-api/kong-publication.js";
import { assertLegacyRoute, compileKongRoute, type ScopedRoute } from "../app-api/kong-route-spec.js";
import { appJwtSigningKey, environmentOwnerTags } from "../app-api/runtime-types.js";
import type { ApiEvidence } from "./api.js";

type Registry = ReadonlyMap<
  string,
  Pick<RegistryTarget, "teamId" | "gatewayHost" | "attemptId" | "fcEndpoint" | "callerAppIds">
>;
type Send = (url: string, init: RequestInit) => Promise<Response>;
type Edge = ApiEvidence["edges"][number];

function expectedRoutes(environmentId: string, evidence: ApiEvidence[], registry: Registry) {
  const edges = new Map<string, Edge>();
  for (const row of evidence) {
    for (const edge of row.edges) {
      assertLegacyRoute(edge,true);
      if (
        edge.gatewayId !== environmentId ||
        (edges.has(edge.routeId) && !isDeepStrictEqual(edges.get(edge.routeId), edge))
      )
        throw Error();
      edges.set(edge.routeId, edge);
    }
  }
  const specs = new Map<string, ReturnType<typeof compileKongRoute>>();
  const groups = new Map<string, Set<string>>();
  for (const { providerAppId, method, path, actual } of edges.values()) {
    if (!actual.length) continue;
    const target = registry.get(providerAppId);
    if (!target) throw Error();
    const callers = groups.get(providerAppId) ?? new Set<string>();
    for (const appId of actual) callers.add(appId);
    groups.set(providerAppId, callers);
    const spec = compileKongRoute({
      environmentId,
      teamId: target.teamId,
      targetAppId: providerAppId,
      method,
      path,
      gatewayHost: target.gatewayHost,
      upstreamOrigin: target.fcEndpoint,
      attemptId: target.attemptId,
      fcOriginAuth: true,
      callerAppIds: actual,
      ...appJwtSigningKey(providerAppId),
    });
    if (specs.has(spec.route.name)) throw Error();
    specs.set(spec.route.name, spec);
  }
  if (groups.size !== registry.size) throw Error();
  for (const [id, callers] of groups) {
    if (!isDeepStrictEqual(callers, new Set(registry.get(id).callerAppIds))) throw Error();
  }
  return specs;
}

export async function verifyKongConfig(
  environmentId: string,
  evidence: ApiEvidence[],
  registry: Registry,
  send: Send,
) {
  const specs = expectedRoutes(environmentId, evidence, registry);
  // The publisher's readService checks upstream and plugins but tolerates
  // disabled services. Require availability on the same GET used for binding.
  const read: Send = async (url, init) => {
    if (init.method && init.method !== "GET") throw Error();
    const response = await send(url, init);
    const service = /^\/services\/([^/]+)$/.exec(new URL(url).pathname);
    if (service && response.ok) {
      const row = (await response.clone().json()) as { enabled?: unknown; name?: unknown };
      if (row.enabled !== true || row.name !== service[1]) throw Error();
    }
    return response;
  };
  const admin = createKongAdminAdapter(environmentId, origin, read, async () => {
    throw Error();
  });
  const tags = environmentOwnerTags(environmentId);
  function owned({ tags: actual }: Record<string, unknown>) {
    return (
      Array.isArray(actual) &&
      tags.every((t) => actual.includes(t)) &&
      actual.every(
        (t) => typeof t === "string" && (!t.startsWith("teamclu-app-api-env-") || tags.includes(t)),
      )
    );
  }
  async function get(path: string) {
    const response = await send(origin + path, { method: "GET", redirect: "error" });
    if (response.status !== 200 || response.redirected) throw Error();
    const row = await response.json();
    if (!row || typeof row !== "object" || Array.isArray(row)) throw Error();
    return row as Record<string, unknown>;
  }

  // Withdrawals intentionally leave services and inert routes in place.
  const managed = new Set(await admin.listManaged("routes"));
  for (const name of managed) {
    if (specs.has(name)) continue;
    const row = await get("/routes/" + name);
    if (
      !owned(row) ||
      row.name !== name ||
      row.expression !== 'http.method == "GET" && http.method == "POST"'
    )
      throw Error();
  }
  for (const spec of specs.values()) {
    if (
      !managed.has(spec.route.name) ||
      !(await admin.readRoute(spec.route)) ||
      !(await admin.readService(spec))
    )
      throw Error();
  }

  // A correct allow list still permits an unexpected consumer assigned to
  // an allowed group. Check the reverse mapping without reading passwords.
  if (!specs.size) return;
  const members = new Map<string, string>();
  for (const id of new Set([...registry.values()].flatMap((t) => t.callerAppIds))) {
    const consumer = await get("/consumers/" + id);
    if (!owned(consumer) || consumer.username !== id || !consumer.id || typeof consumer.id !== "string")
      throw Error();
    const plugins = await get("/consumers/" + id + "/plugins");
    if (!Array.isArray(plugins.data) || plugins.data.length || plugins.next != null || plugins.offset != null)
      throw Error();
    members.set("app-" + id, consumer.id);
  }
  if (new Set(members.values()).size !== members.size) throw Error();
  const seen = new Set<string>();
  let path = "/acls";
  for (let page = 0; page < 100; page++) {
    const result = await get(path);
    if (!Array.isArray(result.data)) throw Error();
    for (const row of result.data) {
      if (typeof row.group !== "string") throw Error();
      if (!members.has(row.group)) continue;
      if (!owned(row) || row.consumer?.id !== members.get(row.group) || seen.has(row.group)) throw Error();
      seen.add(row.group);
    }
    if (result.next == null && result.offset == null) {
      if (seen.size !== members.size) throw Error();
      return;
    }
    if (
      typeof result.next !== "string" ||
      !result.next ||
      typeof result.offset !== "string" ||
      !result.offset
    )
      throw Error();
    path = "/acls?offset=" + encodeURIComponent(result.offset);
  }
  throw Error();
}

export type ScopedGatewayEvidence = {
  gatewayEnvironmentId: string;
  generation: string;
  snapshotHash: string;
  routes: ScopedRoute[];
};

/** A trusted full-generation observation, never an App-keyed subset or caller-supplied route. */
export async function verifyScopedGateway(
  evidence: ScopedGatewayEvidence,
  snapshot: ApprovedKongSnapshot,
  admin: KongPublicationAdmin,
  current: () => Promise<void>,
): Promise<string> {
  const scoped = snapshot.scoped;
  if (!scoped || evidence.gatewayEnvironmentId !== scoped.gatewayEnvironmentId ||
      evidence.generation !== scoped.generation || evidence.snapshotHash !== snapshot.snapshotHash ||
      evidence.routes.length !== scoped.routes.length) throw Error("gateway_probe_failed");
  const byReservation = (a: ScopedRoute["target"], b: ScopedRoute["target"]) =>
    a.reservationId < b.reservationId ? -1 : a.reservationId > b.reservationId ? 1 : 0;
  const normalize = (r: ScopedRoute) => ({ ...r, callers: [...r.callers].sort(byReservation) });
  const expected = new Map(scoped.routes.map((route) => [route.routeId, normalize(route)]));
  for (const route of evidence.routes) {
    if (!isDeepStrictEqual(expected.get(route.routeId), normalize(route))) throw Error("gateway_probe_failed");
    expected.delete(route.routeId);
  }
  if (expected.size) throw Error("gateway_probe_failed");
  return verifyKongSnapshot(snapshot, admin, current);
}


/** Compare the independent v1 edge view before reading the entire mixed gateway.
 * The snapshot comes from the same fenced controller as the v2 manifest. */
export async function verifyMixedGateway(
  legacy: ApiEvidence[], evidence: ScopedGatewayEvidence, snapshot: ApprovedKongSnapshot,
  admin: KongPublicationAdmin, current: () => Promise<void>,
) {
  const routes = new Map<string, string[]>();
  const edges = new Map<string, Edge>();
  for (const row of legacy) {
    for (const edge of row.edges) {
      assertLegacyRoute(edge, true);
      if (edge.gatewayId !== snapshot.environmentId ||
          (edges.has(edge.routeId) && !isDeepStrictEqual(edges.get(edge.routeId), edge))) throw Error("gateway_probe_failed");
      edges.set(edge.routeId, edge);
    }
  }
  for (const edge of edges.values()) {
    if (!edge.actual.length) continue;
    const key = JSON.stringify([edge.providerAppId, edge.method, edge.path]);
    if (routes.has(key)) throw Error("gateway_probe_failed");
    routes.set(key, edge.actual);
  }
  for (const route of snapshot.routes) {
    const key = JSON.stringify([route.targetAppId, route.method, route.path]);
    if (!isDeepStrictEqual(routes.get(key), [...route.callerAppIds].sort())) throw Error("gateway_probe_failed");
    routes.delete(key);
  }
  if (routes.size) throw Error("gateway_probe_failed");
  return verifyScopedGateway(evidence, snapshot, admin, current);
}
