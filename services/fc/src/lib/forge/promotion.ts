import type { AppRepoRow } from "../app-platform/hooks.js";
import { validEnvironmentBranch } from "../app-environments/create.js";
import { environmentUnavailable } from "../app-environments/resolve.js";
import { ApiError } from "../http-utils.js";
import { environmentBranches, managedRepository } from "./environment-branches.js";

/** Only construct from a persisted server snapshot, never a request body. */
export interface PromotionPin {
  requestId: string;
  repositoryId: string;
  sourceBranch: string;
  sourceSha: string;
  targetBranch: string;
  targetSha: string;
  expectedTreeSha: string;
  prNumber?: number | null;
}

export interface PromotionReceipt extends PromotionPin {
  prNumber: number | null;
  state: "contained" | "open" | "merged";
  mergeSha: string | null;
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new ApiError(409, "promotion_snapshot_changed", "Cannot verify the pinned promotion snapshot");
}

const sha = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{40}$/.test(s);
const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;

/** The caller owns authorization, operation leases, build input checks and receipt storage. */
export function createPromotionForge(app: AppRepoRow, env: NodeJS.ProcessEnv = process.env, request: typeof fetch = fetch) {
  const repo = managedRepository(app, env);
  const branches = environmentBranches(app, undefined, env, request);

  async function sendRequest(path: string, method = "GET", data?: object) {
    const response = await request((path === "/user" ? repo.api : repo.root) + path, {
      method, redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { Authorization: repo.authorization, "Content-Type": "application/json" },
      body: data && JSON.stringify(data),
    });
    if ([401,403].includes(response.status)) throw new ApiError(403, "forbidden", "Repository access denied");
    if (!response.ok) environmentUnavailable();
    return response;
  }

  async function send(path: string, method = "GET", data?: object) {
    const response = await sendRequest(path, method, data);
    return method === "GET" ? await response.json() as any : null;
  }

  async function commit(id: string) {
    check(sha(id));
    const row = await send("/git/commits/" + id);
    check(row?.sha === id && sha(row.commit?.tree?.sha) && Array.isArray(row.parents));
    const parents: string[] = row.parents.map((p: {sha?:string}) => { check(sha(p?.sha)); return p.sha; });
    return { tree: row.commit.tree.sha as string, parents };
  }

  // Bounded search in both directions. Diverged or unproven histories need a fresh tested version.
  async function contained(pin: PromotionPin, source: Awaited<ReturnType<typeof commit>>) {
    if (pin.sourceSha === pin.targetSha) return true;
    const fromSource = new Set(source.parents);
    const fromTarget = new Set([pin.targetSha]);
    const seen = new Set<string>();
    for (let i = 0; i < 32; i++) {
      if (fromTarget.has(pin.sourceSha)) return true;
      if (fromSource.has(pin.targetSha)) return false;
      const next = [fromSource,fromTarget].map(set => {
        const id = [...set].find(key => !seen.has(key));
        if (!id) return;
        seen.add(id);
        return commit(id).then(row => row.parents.forEach(parent => set.add(parent)));
      });
      if (!next.some(Boolean)) break;
      await Promise.all(next);
    }
    throw new ApiError(409,"promotion_history_unverified","Cannot establish promotion ancestry");
  }

  async function run(pin: PromotionPin, action: "prepare" | "review" | "merge" | "close", beforeMerge?: () => Promise<void>): Promise<PromotionReceipt | null> {
    check(typeof pin.requestId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(pin.requestId));
    check(sha(pin.sourceSha) && sha(pin.targetSha) && sha(pin.expectedTreeSha));
    check([pin.sourceBranch,pin.targetBranch].every(b => typeof b === "string" && validEnvironmentBranch(b)));
    check(pin.prNumber == null || positive(pin.prNumber));
    check(await branches.repositoryId() === pin.repositoryId);
    const head = "teamclu/promotion/" + pin.requestId;
    check(head !== pin.targetBranch && head !== pin.sourceBranch);
    const title = "TeamClu promotion " + pin.requestId;
    const source = action === "close" ? null : await commit(pin.sourceSha);
    if (source) check(source.tree === pin.expectedTreeSha);
    let number = pin.prNumber;
    if (!number && source) {
      check(await branches.head(pin.targetBranch) === pin.targetSha);
      if (await contained(pin, source)) {
        return { ...pin, state:"contained", prNumber:null, mergeSha:null };
      }
      check(pin.sourceBranch !== pin.targetBranch && action === "prepare");
    }

    const actor = await send("/user");
    check(positive(actor?.id));
    function owned(pr: any) {
      check(positive(pr?.number) && pr.title === title && pr.user?.id === actor.id);
      for (const ref of [pr.head,pr.base]) {
        check(ref?.repo?.full_name === repo.fullName && positive(ref.repo.id)
          && repo.namespace + ":" + ref.repo.id === pin.repositoryId);
      }
      check(pr.head.ref === head && pr.head.sha === pin.sourceSha && pr.base.ref === pin.targetBranch);
      return pr.number as number;
    }
    async function find() {
      // Scan oldest first so new PRs append rather than shifting earlier
      // pages. Never treat a short page or a repeated page as proof of absence.
      let found: number | null = null;
      let total: number | undefined;
      const seen = new Set<number>();
      const deadline = Date.now() + 30000;
      for (let page = 1; Date.now() < deadline; page++) {
        const response = await sendRequest("/pulls?state=all&sort=oldest&limit=30&page=" + page);
        const count = response.headers.get("x-total-count");
        if (count !== null) {
          check(/^\d+$/.test(count) && Number.isSafeInteger(Number(count)));
          check(total === undefined || total === Number(count));
          total = Number(count);
        }
        const next = /rel="?next"?/i.test(response.headers.get("link") ?? "");
        const rows = await response.json();
        check(Array.isArray(rows));
        for (const row of rows) {
          check(positive(row?.number) && !seen.has(row.number));
          check(typeof row.title === "string" && typeof row.head?.ref === "string");
          seen.add(row.number);
          if (row?.head?.ref !== head && row?.title !== title) continue;
          check(!found);
          found = owned(row);
        }
        check(total === undefined || seen.size <= total);
        if (!rows.length || seen.size === total) {
          check(!next && (total === undefined || seen.size === total));
          return found;
        }
      }
      environmentUnavailable();
    }
    if (!number) number = await find();
    if (!number) {
      if (action === "close") return null;
      check(action === "prepare");
      if (!await branches.head(head)) {
        try { await branches.create(head,pin.sourceSha); }
        catch (error) { if (await branches.head(head) !== pin.sourceSha) throw error; }
      }
      check(await branches.head(head) === pin.sourceSha && await branches.head(pin.targetBranch) === pin.targetSha);
      try { await send("/pulls","POST",{head,base:pin.targetBranch,title}); }
      catch (error) { if (!(number = await find())) throw error; }
      number ??= await find();
      check(number);
    }
    const path = "/pulls/" + number;
    async function read() {
      const row = await send(path);
      check(owned(row) === number);
      return row;
    }
    const pr = await read();
    if (action === "close") {
      if (pr.merged === false && pr.state === "open") {
        await send(path,"PATCH",{state:"closed"});
        check((await read()).state === "closed");
      } else check(pr.state === "closed");
      return null;
    }
    async function checkPolicy(expectedHead: string) {
      const ci = await send("/commits/" + pin.sourceSha + "/status");
      // Managed Gitea returns pending + zero for a commit with no status reports.
      // An actual pending check or a malformed response must still block the merge.
      check(ci?.sha === pin.sourceSha && (
        (ci.state === "pending" && ci.total_count === 0) ||
        (ci.state === "success" && positive(ci.total_count))
      ));
      const target = await send("/branches/" + encodeURIComponent(pin.targetBranch));
      // Gitea enforces configured branch rules on the non-forced merge below.
      check(target?.name === pin.targetBranch && target.commit?.id === expectedHead
        && typeof target.protected === "boolean" && target.user_can_merge === true);
    }
    async function merged(row: any): Promise<PromotionReceipt> {
      check(row.merged === true && row.state === "closed" && sha(row.merge_commit_sha));
      const result = await commit(row.merge_commit_sha);
      check(result.tree === pin.expectedTreeSha && result.parents.length === 2
        && result.parents[0] === pin.targetSha && result.parents[1] === pin.sourceSha);
      await checkPolicy(row.merge_commit_sha);
      return {...pin, prNumber:number, state:"merged", mergeSha:row.merge_commit_sha};
    }
    if (pr.merged === true) return merged(pr);
    check(pr.state === "open" && pr.merged === false && pr.base.sha === pin.targetSha);
    check(await branches.head(head) === pin.sourceSha && await branches.head(pin.targetBranch) === pin.targetSha);
    if (action === "prepare") return {...pin,prNumber:number,state:"open",mergeSha:null};
    check(pr.mergeable === true && pr.draft === false);
    // Human approval can precede CI. Only merge consumes repository write authority.
    if (action === "review") return {...pin,prNumber:number,state:"open",mergeSha:null};
    await checkPolicy(pin.targetSha);
    await beforeMerge?.();
    // Never force or enqueue an automatic merge. The repository enforces its required reviews.
    try {
      await send(path + "/merge","POST",{Do:"merge",head_commit_id:pin.sourceSha,force_merge:false,
        merge_when_checks_succeed:false,delete_branch_after_merge:false});
    } catch (error) {
      const actual = await read();
      if (actual.merged !== true) throw error;
      return merged(actual);
    }
    return merged(await read());
  }

  async function perform(pin: PromotionPin, action: Parameters<typeof run>[1], beforeMerge?: () => Promise<void>) {
    try { return await run({...pin},action,beforeMerge); }
    catch (error) {
      if (error instanceof ApiError) throw error;
      environmentUnavailable();
    }
  }
  return {
    prepare: (pin: PromotionPin) => perform(pin,"prepare"),
    review: (pin: PromotionPin) => perform(pin,"review"),
    merge: (pin: PromotionPin, beforeMerge?: () => Promise<void>) => perform(pin,"merge",beforeMerge),
    async close(pin: PromotionPin) { await perform(pin,"close"); },
  };
}

// Gitea authenticates the viewer itself. Do not proxy a privileged code diff or
// turn a private API origin into a Desktop link.
export function requestReviewLinks(app:AppRepoRow, row:any, env:NodeJS.ProcessEnv = process.env) {
  const links:{live?:string;pull?:string} = {};
  if (!env.GITEA_PUBLIC_URL || row.kind !== "promotion") return links;
  try {
    const base = new URL(env.GITEA_PUBLIC_URL);
    if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) return links;
    const {fullName,namespace} = managedRepository(app,env);
    const {repositoryId,targetCommitSha,commitSha} = row.snapshot;
    if (!repositoryId.startsWith(namespace + ":")) return links;
    const root = base.href.replace(/\/+$/, "") + "/" + fullName;
    const number = row.forgeProof?.prNumber;
    if (Number.isSafeInteger(number) && number > 0) links.pull = root + "/pulls/" + number;
    if ([targetCommitSha,commitSha].every(s=>typeof s === "string" && /^[a-f0-9]{40}$/.test(s))) {
      links.live = root + "/compare/" + targetCommitSha + ".." + commitSha;
    }
  } catch { return {}; }
  return links;
}
