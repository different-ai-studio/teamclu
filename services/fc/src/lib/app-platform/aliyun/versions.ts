import { createHash, randomBytes } from "node:crypto";
import { RuntimeOptions } from "@alicloud/tea-util";
import FcClient, * as fc from "@alicloud/fc20230330";
import type { FcTarget, SwitchIntent, VersionRef } from "../../app-environments/fc-state.js";
import { AliasWriteOutcomeUnknownError } from "../provider.js";
import { ambiguousWriteFailure, FUNCTION_WRITE_RUNTIME, VERIFICATION_READ_RUNTIME,
  functionMatchesWrite, validArchiveChecksum } from "./fc.js";

const WRITE = new RuntimeOptions(FUNCTION_WRITE_RUNTIME);
const READ = new RuntimeOptions(VERIFICATION_READ_RUNTIME);

type AliasProof = { operationId: string; digest: string };
type DispatchProof = (step: "prepare" | "rejected", digest: string) => Promise<void>;
const markerHash = (value: string) => createHash("sha256").update(value).digest("hex");

export interface FcVersions {
  /** Server-only readback for evidence. Never serialize the variable map. */
  verifySwitchOwner?(ref: VersionRef, operationId: string, versionOperationId: string, markerDigest?: string | null): Promise<void>;
  readVersionConfig?(ref: VersionRef): Promise<VersionConfig>;
  readServing?(ref: VersionRef): Promise<fc.Function>;
  readVersion(ref: VersionRef): Promise<Pick<fc.Function, "functionId" | "functionName" | "codeChecksum" | "environmentVariables">>;
  publish(target: FcTarget, operationId: string, expectedChecksum: string): Promise<VersionRef>;
  readStable(target: FcTarget, proof?: AliasProof): Promise<{ primary: string; weighted: string[] } | null>;
  switchStable(target: FcTarget, intent: SwitchIntent, proof?: DispatchProof): Promise<void>;
  references(target: FcTarget): Promise<Set<string>>;
  remove(ref: VersionRef): Promise<void>;
}

/** Server-side expected ZIP write, never returned to the caller. */
export type VersionConfig = Pick<fc.UpdateFunctionInput, "runtime" | "environmentVariables" | "handler" |
  "internetAccess" | "role" | "memorySize" | "cpu" | "timeout" | "diskSize" | "vpcConfig" |
  "logConfig" | "customRuntimeConfig" | "layers">;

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
    if (Number(error?.statusCode) >= 400 && Number(error.statusCode) < 500) await rejected?.();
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

  return {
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
    readVersionConfig: ({ target, versionId }) => read(async () => {
      const { runtime, handler, environmentVariables, internetAccess, role, memorySize, cpu, timeout,
        diskSize, vpcConfig, logConfig, customRuntimeConfig, layers } = await identity(target, numeric(versionId));
      return { runtime, handler, environmentVariables, internetAccess, role, memorySize, cpu, timeout,
        diskSize, vpcConfig, logConfig, customRuntimeConfig, layers: layers?.map(layer => layer.arn) };
    }),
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
    async remove({ target, versionId }) {
      await read(async () => {
        await identity(target);
        check((await versions(target)).some(row => row.versionId === numeric(versionId)));
        check(!(await references(target)).has(versionId));
      });
      await write(async () => {
        await client.deleteFunctionVersionWithOptions(target.functionName, versionId, {}, WRITE);
      });
    },
  };
}
