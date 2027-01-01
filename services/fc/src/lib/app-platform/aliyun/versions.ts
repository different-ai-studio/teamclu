import { createHash, randomBytes } from "node:crypto";
import { RuntimeOptions } from "@alicloud/tea-util";
import FcClient, * as fc from "@alicloud/fc20230330";
import type { FcTarget, SwitchIntent, VersionRef } from "../../app-environments/fc-state.js";
import { assertFcVersionConfig } from "../../app-environments/fc-adopt.js";
import { AliasWriteOutcomeUnknownError } from "../provider.js";
import { ambiguousWriteFailure, EMPTY_TRIGGER_LIST_RUNTIME, FUNCTION_WRITE_RUNTIME, VERIFICATION_READ_RUNTIME,
  functionMatchesWrite, supportedEntryFunction, validArchiveChecksum } from "./fc.js";

const WRITE = new RuntimeOptions(FUNCTION_WRITE_RUNTIME);
const READ = new RuntimeOptions(VERIFICATION_READ_RUNTIME);
type AliasProof = { operationId: string; digest: string };
type DispatchProof = (step: "prepare" | "rejected", digest: string) => Promise<void>;
const markerHash = (value: string) => createHash("sha256").update(value).digest("hex");

export type FcInventory = {
  target: FcTarget; serving: string; aliasOwner: string; aliasDigest?: string | null;
  triggerId: string; versions: Record<string, string>;
};

export type FcGcCandidate = { versionId: string; publisher: string; pending: boolean };
export type FcGcInventory = FcInventory & { candidates: readonly FcGcCandidate[] };

export interface FcVersions {
  checkGc?(plan: FcGcInventory, id: string): Promise<boolean>;
  absent?(ref: VersionRef): Promise<boolean>;
  cleanupManaged?(plan: FcInventory, stage: "before" | "aliases" | "versions" | "function",
    signal: AbortSignal, beforeDelete: () => void): Promise<void | string>;
  /** Server-only readback for evidence. Never serialize the variable map. */
  verifySwitchOwner?(ref: VersionRef, operationId: string, versionOperationId: string, markerDigest?: string | null): Promise<void>;
  /** Private adoption snapshot. Keep the configuration in memory only. */
  readLatestBaseline?(target: FcTarget, initialBaseline?: boolean): Promise<{ checksum: string; config: VersionConfig }>;
  readVersionConfig?(ref: VersionRef): Promise<VersionConfig>;
  readServing?(ref: VersionRef): Promise<fc.Function>;
  readVersion(ref: VersionRef): Promise<Pick<fc.Function, "functionId" | "functionName" | "codeChecksum" | "environmentVariables">>;
  publish(target: FcTarget, operationId: string, expectedChecksum: string): Promise<VersionRef>;
  readStable(target: FcTarget, proof?: AliasProof): Promise<{ primary: string; weighted: string[] } | null>;
  switchStable(target: FcTarget, intent: SwitchIntent, proof?: DispatchProof): Promise<void>;
  references(target: FcTarget): Promise<Set<string>>;
  remove(ref: VersionRef | (VersionRef & FcGcInventory), authorize?: () => Promise<void>): Promise<void>;
}

/** Server-side expected ZIP write, never returned to the caller. */
export type VersionConfig = Pick<fc.UpdateFunctionInput, "runtime" | "environmentVariables" | "handler" |
  "internetAccess" | "role" | "memorySize" | "cpu" | "timeout" | "diskSize" | "vpcConfig" |
  "logConfig" | "customRuntimeConfig" | "layers">;

function versionConfig(fn: fc.Function): VersionConfig {
  const { runtime, handler, environmentVariables, internetAccess, role, memorySize, cpu, timeout,
    diskSize, vpcConfig, logConfig, customRuntimeConfig, layers } = fn;
  return { runtime, handler, environmentVariables, internetAccess, role, memorySize, cpu, timeout,
    diskSize, vpcConfig, logConfig, customRuntimeConfig, layers: layers?.map(layer => layer.arn) };
}

function check(condition: unknown): asserts condition {
  if (!condition) throw Error("fc_version_unverified");
}

function numeric(id: unknown): string {
  check(typeof id === "string" && /^[1-9][0-9]*$/.test(id));
  return id;
}

function description(id: string) {
  check(typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id));
  return "teamclu:" + id;
}

// SDK exceptions can include signed requests and full function configurations.
async function read<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch { throw Error("fc_version_unverified"); }
}

// SDK 4.8.5 exposes no modeled CAS or idempotency token for these writes.
// Only the fenced single writer may call them. On unknown outcome the operation
// must stay locked until reconciled; an empty list alone never permits a retry.
async function write<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch { throw Error("fc_version_write_unknown"); }
}

async function writeAlias(dispatch: () => Promise<unknown>, rejected?: () => Promise<void>) {
  try { await dispatch(); }
  catch (error: any) {
    if (ambiguousWriteFailure(error) || [408, 502, 503, 504].includes(Number(error?.statusCode)))
      throw new AliasWriteOutcomeUnknownError();
    // Only a modeled response to this single, non-retried SDK write can
    // prove rejection. HTTP status alone may be from an intermediary.
    const { statusCode, code, data } = error ?? {};
    if (error instanceof Error && error.name === "ClientError" && data &&
        (data.statusCode === undefined || data.statusCode === statusCode) &&
        (data.Code ?? data.code) === code && (data.code === undefined || data.code === code) &&
        ((statusCode === 400 && code === "InvalidArgument") || (statusCode === 403 && code === "AccessDenied"))) {
      await rejected?.();
    }
    throw Error("fc_version_unverified");
  }
}

async function pages<B extends { nextToken?: string }, T>(
  request: (nextToken?: string) => Promise<{ body?: B }>, items: (body: B) => T[] | undefined,
): Promise<T[]> {
  const rows: T[] = [];
  const seen = new Set<string>();
  let token: string | undefined;
  do {
    const { body } = await request(token);
    check(body);
    const page = items(body);
    check(Array.isArray(page));
    rows.push(...page);
    token = body.nextToken;
    if (token != null) {
      check(typeof token === "string" && !seen.has(token));
      seen.add(token);
    }
  } while (token);
  return rows;
}

export function makeFcVersions(
  client: InstanceType<typeof FcClient.default>,
  placement: Pick<FcTarget, "accountId" | "region">,
  expected?: VersionConfig,
): FcVersions {
  // Request-local duplicate guard, including concurrent calls. The durable
  // deployment fence owns recovery across requests and process restarts.
  const issued = new Set<string>();

  async function identity(t: FcTarget, qualifier?: string) {
    check(t.accountId === placement.accountId && t.region === placement.region && t.functionId && t.functionName);
    const { body } = await client.getFunctionWithOptions(t.functionName, new fc.GetFunctionRequest({ qualifier }), {}, READ);
    check(body && body.functionName === t.functionName && body.functionId === t.functionId);
    return body;
  }

  async function versions(t: FcTarget) {
    const rows = await pages(token => client.listFunctionVersionsWithOptions(t.functionName,
      new fc.ListFunctionVersionsRequest({ nextToken: token }), {}, READ), b => b.versions);
    const ids = new Set(rows.map(row => numeric(row.versionId)));
    check(ids.size === rows.length);
    return rows;
  }

  async function aliases(t: FcTarget, marker?: string, digest?: string | null) {
    const rows = await pages(token => client.listAliasesWithOptions(t.functionName,
      new fc.ListAliasesRequest({ nextToken: token }), {}, READ), b => b.aliases);
    const result = new Map<string, { primary: string; weighted: string[] }>();
    for (const row of rows) {
      check(typeof row.aliasName === "string" && row.aliasName && !result.has(row.aliasName));
      if (marker && row.aliasName === "stable") {
        if (digest == null) check(row.description === marker);
        else check(row.description?.startsWith(marker + ":") &&
          /^[a-f0-9]{32}$/.test(row.description.slice(marker.length + 1)) && markerHash(row.description) === digest);
      }
      const weights = row.additionalVersionWeight ?? {};
      check(typeof weights === "object" && !Array.isArray(weights));
      result.set(row.aliasName, { primary: numeric(row.versionId), weighted: Object.keys(weights).map(numeric) });
    }
    return result;
  }

  async function stable(t: FcTarget, proof?: AliasProof) {
    await identity(t);
    const alias = (await aliases(t, proof && description(proof.operationId), proof?.digest)).get("stable") ?? null;
    await identity(t);
    return alias;
  }

  async function references(t: FcTarget) {
    await identity(t);
    const refs = new Set<string>();
    const names = await aliases(t);
    for (const alias of names.values()) {
      refs.add(alias.primary);
      alias.weighted.forEach(id => refs.add(id));
    }
    function protect(qualifier: string) {
      if (qualifier !== "LATEST" && !names.has(qualifier)) refs.add(numeric(qualifier));
    }
    const scaling = await pages(token => client.listScalingConfigsWithOptions(
      new fc.ListScalingConfigsRequest({ functionName: t.functionName, nextToken: token }), {}, READ), b => b.scalingConfigs);
    const prefix = `acs:fc:${t.region}:${t.accountId}:functions/${t.functionName}/`;
    for (const row of scaling) {
      check(row.functionArn?.startsWith(prefix));
      protect(row.functionArn.slice(prefix.length));
    }
    const triggers = await pages(token => client.listTriggersWithOptions(t.functionName,
      new fc.ListTriggersRequest({ limit: 1, nextToken: token }), {}, READ), b => b.triggers);
    for (const row of triggers) protect(row.qualifier ?? "LATEST");
    const domains = await pages(token => client.listCustomDomainsWithOptions(
      new fc.ListCustomDomainsRequest({ limit: 1, nextToken: token }), {}, READ), b => b.customDomains);
    for (const domain of domains) {
      const routes = domain.routeConfig?.routes;
      check(Array.isArray(routes));
      for (const route of routes) {
        check(route.functionName);
        if (route.functionName === t.functionName) protect(route.qualifier ?? "LATEST");
      }
    }
    await identity(t);
    return refs;
  }

  // Managed FC functions have one private trigger, one alias, no direct
  // domain routes, and no externally provisioned scale or numeric versions.
  async function inspect(plan: FcInventory, stage: "gc" | "aliases" | "versions" | "function" | "before") {
    const t = plan.target;
    await identity(t);
    const rows = await versions(t);
    const ids = new Set(rows.map(row => numeric(row.versionId)));
    for (const row of rows) check(row.description === description(plan.versions[numeric(row.versionId)]));
    const live = stage === "gc" || stage === "before";
    const names = await aliases(t, description(plan.aliasOwner), plan.aliasDigest);
    const alias = names.get("stable");
    check(names.size === (alias ? 1 : 0));
    if (alias) check((live || stage === "aliases") && alias.primary === plan.serving && !alias.weighted.length && ids.has(plan.serving));
    if (live) check(alias);
    if (stage === "before" || stage === "aliases" || stage === "versions") check(ids.size === Object.keys(plan.versions).length);
    if (stage === "function") check(ids.size === 0);
    const triggers = await pages(token => client.listTriggersWithOptions(t.functionName,
      new fc.ListTriggersRequest({ limit: 1, nextToken: token }), {}, live ? READ : EMPTY_TRIGGER_LIST_RUNTIME), b => b.triggers);
    check(triggers.length === (live ? 1 : 0));
    for (const row of triggers) check(row.triggerType === "http" && row.triggerName === "http" &&
      row.qualifier === "stable" && !!plan.triggerId && row.triggerId === plan.triggerId);
    const domains = await pages(token => client.listCustomDomainsWithOptions(
      new fc.ListCustomDomainsRequest({ limit: 1, nextToken: token }), {}, READ), b => b.customDomains);
    for (const domain of domains) {
      const routes = domain.routeConfig?.routes;
      check(Array.isArray(routes) && routes.every(r => r.functionName && r.functionName !== t.functionName));
    }
    const scale = await pages(token => client.listScalingConfigsWithOptions(
      new fc.ListScalingConfigsRequest({ functionName: t.functionName, nextToken: token }), {}, READ), b => b.scalingConfigs);
    const prefix = `acs:fc:${t.region}:${t.accountId}:functions/${t.functionName}/`;
    const qualifiers = new Set<string>();
    for (const c of scale) {
      check(c.functionArn?.startsWith(prefix));
      const q = c.functionArn.slice(prefix.length);
      check((q === "stable" || q === "LATEST") && !qualifiers.has(q) &&
        (c.minInstances === 0 || c.minInstances === 1) && !c.currentError && !c.enableMixMode &&
        c.enableOnDemandScaling !== false && !c.residentPoolId && !c.requestDispatchPolicy &&
        !c.scheduledPolicies?.length && !c.horizontalScalingPolicies?.length);
      qualifiers.add(q);
    }
    if (!live && stage !== "aliases") check(!qualifiers.size);
    await identity(t);
    return { ids, alias, qualifiers };
  }

  async function checkGc(plan: FcGcInventory, versionId: string) {
    check(versionId !== plan.serving && plan.versions[numeric(versionId)]);
    const { ids } = await inspect(plan, "gc");
    const pending = new Set(plan.candidates.filter(candidate => candidate.pending).map(candidate => candidate.versionId));
    // Only a recorded delete attempt can explain an absent registry entry.
    check(Object.keys(plan.versions).every(id => ids.has(id) || pending.has(id)));
    return ids.has(versionId);
  }

  async function absent({ target, versionId }: VersionRef) {
    await identity(target);
    if ((await versions(target)).some(row => row.versionId === numeric(versionId))) return false;
    try { await identity(target, numeric(versionId)); return false; }
    catch (error: any) {
      check(error?.statusCode === 404 && ["VersionNotFound","FunctionVersionNotFound"].includes(error.code));
    }
    await identity(target);
    return true;
  }

  return {
    checkGc: (plan, id) => read(() => checkGc(plan, id)),
    absent: ref => read(() => absent(ref)),
    cleanupManaged: (plan, stage, signal, beforeDelete) => read(async () => {
      const name = plan.target.functionName;
      let inventory = await inspect(plan, stage);
      if (stage === "aliases") {
        for (const qualifier of inventory.qualifiers) {
          signal.throwIfAborted();
          beforeDelete();
          await client.deleteScalingConfigWithOptions(name, new fc.DeleteScalingConfigRequest({ qualifier }), {}, WRITE);
          inventory = await inspect(plan, stage);
          check(!inventory.qualifiers.has(qualifier));
        }
        check(!inventory.qualifiers.size);
        if (inventory.alias) {
          signal.throwIfAborted();
          beforeDelete();
          await client.deleteAliasWithOptions(name, "stable", {}, WRITE);
          // Verify the deletion against the same function without another
          // slow trigger scan. The next write runs a full inspection again.
          await identity(plan.target);
          check((await aliases(plan.target)).size === 0);
        }
      }
      if (stage === "versions") {
        // The queue persists each confirmed ID before attempting another.
        // A later read timeout cannot turn this result into an unknown write.
        const id = inventory.ids.values().next().value;
        if (!id) return;
        signal.throwIfAborted();
        beforeDelete();
        await client.deleteFunctionVersionWithOptions(name, id, {}, WRITE);
        check(await absent({ target: plan.target, versionId: id }));
        return id;
      }
    }),
    verifySwitchOwner: ({ target, versionId }, operationId, versionOperationId, markerDigest) => read(async () => {
      await identity(target);
      const publisher = description(versionOperationId);
      const owned = (await versions(target)).filter(row => row.description === publisher);
      check(owned.length === 1 && owned[0].versionId === numeric(versionId));
      const alias = (await aliases(target, description(operationId), markerDigest)).get("stable");
      check(alias?.primary === versionId && !alias.weighted.length);
      await identity(target);
    }),
    readServing: ({ target, versionId }) => read(async () => {
      const alias = await stable(target);
      check(alias?.primary === numeric(versionId) && !alias.weighted.length);
      const body = await identity(target, versionId);
      const arn = "acs:fc:" + target.region + ":" + target.accountId + ":functions/" + target.functionName;
      check(body.functionArn === arn || body.functionArn === arn + "/" + versionId);
      // functionBinding checks the owner ARN without the numeric suffix.
      return Object.assign(new fc.Function({}), body, { functionArn: arn });
    }),
    readLatestBaseline: (target, initialBaseline) => read(async () => {
      const fn = await identity(target, "LATEST");
      const arn = "acs:fc:" + target.region + ":" + target.accountId + ":functions/" + target.functionName;
      check(target.accountId && target.region && target.appId && target.environmentId &&
        (fn.functionArn === arn || fn.functionArn === arn + "/LATEST") &&
        validArchiveChecksum(fn.codeChecksum) && supportedEntryFunction(fn));
      // Detach SDK model prototypes for comparisons across fenced reads.
      const config = structuredClone(versionConfig(fn));
      assertFcVersionConfig(config, target, initialBaseline);
      return { checksum: fn.codeChecksum, config };
    }),
    readVersionConfig: ({ target, versionId }) => read(async () =>
      versionConfig(await identity(target, numeric(versionId)))),
    readVersion: ({ target, versionId }) => read(async () => {
      const { functionId, functionName, codeChecksum, environmentVariables } = await identity(target, numeric(versionId));
      check(validArchiveChecksum(codeChecksum) && environmentVariables);
      return { functionId, functionName, codeChecksum, environmentVariables };
    }),
    async publish(target, operationId, expectedChecksum) {
      const marker = description(operationId);
      const previous = await read(async () => {
        await identity(target);
        const found = (await versions(target)).filter(row => row.description === marker);
        check(found.length <= 1 && validArchiveChecksum(expectedChecksum));
        const current = await identity(target, found[0]?.versionId);
        check(current.codeChecksum === expectedChecksum && expected?.runtime &&
          expected.environmentVariables?.TEAMCLU_DEPLOY_MARKER &&
          functionMatchesWrite(current, expected, target.functionName, true));
        return found[0]?.versionId;
      });
      if (previous) return { target, versionId: previous };
      if (issued.has(operationId)) throw Error("fc_version_write_unknown");
      issued.add(operationId);
      return write(async () => {
        const request = new fc.PublishFunctionVersionRequest({ body: new fc.PublishVersionInput({ description: marker }) });
        const result = await client.publishFunctionVersionWithOptions(target.functionName, request, {}, WRITE);
        return { target, versionId: numeric(result.body?.versionId) };
      });
    },
    readStable: (target, proof) => read(() => stable(target, proof)),
    async switchStable(target, intent, proof) {
      const to = numeric(intent.to);
      const marker = description(intent.operationId);
      await read(async () => {
        await identity(target);
        check((await versions(target)).some(row => row.versionId === to));
        const alias = await stable(target);
        check((alias?.primary ?? null) === intent.from && !alias?.weighted.length);
      });
      const fields = { versionId: to, description: marker, additionalVersionWeight: {} };
      if (intent.from === null) {
        const body = new fc.CreateAliasInput({ ...fields, aliasName: "stable" });
        const request = new fc.CreateAliasRequest({ body });
        await writeAlias(() => client.createAliasWithOptions(target.functionName, request, {}, WRITE));
      } else {
        // Only the provider request carries the nonce. Seeing the numeric
        // target, operation ID or DB reservation alone cannot prove delivery.
        if (proof) fields.description += ":" + randomBytes(16).toString("hex");
        const request = new fc.UpdateAliasRequest({ body: new fc.UpdateAliasInput(fields) });
        const digest = markerHash(fields.description);
        await proof?.("prepare", digest);
        await writeAlias(() => client.updateAliasWithOptions(target.functionName, "stable", request, {}, WRITE),
          proof && (() => proof("rejected", digest)));
      }
    },
    references: target => read(() => references(target)),
    async remove(ref, authorize) {
      const { target, versionId } = ref;
      await read(async () => {
        if ("candidates" in ref) {
          check(await checkGc(ref, versionId));
          return;
        }
        await identity(target);
        check((await versions(target)).some(row => row.versionId === numeric(versionId)));
        check(!(await references(target)).has(versionId));
      });
      await authorize?.();
      await write(async () => {
        await client.deleteFunctionVersionWithOptions(target.functionName, versionId, {}, WRITE);
      });
    },
  };
}
