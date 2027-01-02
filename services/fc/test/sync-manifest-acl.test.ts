import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { handleSyncManifest } from "../src/lib/sync-handlers.js";
import { resetSyncAclCache } from "../src/lib/sync-acl.js";

const CALLER = { userId: "user-1", teamId: "team-1", actorId: "actor-1" };
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** `not.like.` as PostgREST runs it: `*` and `%` match any run, `_` one character. */
function likeToRegExp(pattern: string): RegExp {
  const source = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/[%*]/g, ".*")
    .replace(/_/g, ".");
  return new RegExp(`^${source}$`);
}

let server: Server;
let paths: string[] = [];
let pathFilters: string[][] = [];

before(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    res.setHeader("content-type", "application/json");
    if (url.pathname.endsWith("/team_workspace_config")) {
      res.end(JSON.stringify({ oss_change_seq: paths.length }));
      return;
    }
    const filters = url.searchParams.getAll("path");
    pathFilters.push(filters);
    const after = /change_seq\.gt\.(\d+)/.exec(url.searchParams.get("or") ?? "");
    const hidden = filters.map((filter) => likeToRegExp(filter.replace("not.like.", "")));
    const rows = paths
      .map((path, index) => ({ id: uuid(index + 1), path, change_seq: index + 1, current_version: 1, deleted: false }))
      .filter((row) => row.change_seq > Number(after?.[1] ?? 0))
      .filter((row) => !hidden.some((re) => re.test(row.path)))
      .slice(0, Number(url.searchParams.get("limit")));
    res.end(JSON.stringify(rows));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.SUPABASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test";
});

after(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  resetSyncAclCache();
  pathFilters = [];
});

function rulesClient(prefixes: string[]) {
  const answers: Record<string, unknown[]> = {
    amuxc_path_acl: prefixes.map((path_prefix, index) => ({ id: `rule-${index}`, path_prefix })),
  };
  return {
    from: (table: string) => ({
      select: () => {
        const result = async () => ({ data: answers[table] ?? [], error: null });
        return { eq: result, in: result };
      },
      insert: async () => ({ error: null }),
    }),
  };
}

async function drain(prefixes: string[], limit: number) {
  const seen: string[] = [];
  const cursors: string[] = [];
  let cursor: string | null = null;
  do {
    const res: any = await handleSyncManifest(CALLER, { limit, cursor }, { supabase: rulesClient(prefixes) });
    assert.equal(res.statusCode, 200, res.body);
    const body = JSON.parse(res.body);
    seen.push(...body.items.map((item: any) => item.path));
    cursor = body.nextCursor;
    if (cursor) cursors.push(Buffer.from(cursor, "base64").toString("utf8"));
    assert.ok(cursors.length <= paths.length, "the cursor must advance");
  } while (cursor);
  return { seen, cursors };
}

describe("manifest with folder names that hold LIKE wildcards", () => {
  for (const [name, denied, sibling] of [
    ["underscore", "knowledge/a_b/", "knowledge/axb/"],
    ["percent", "knowledge/1%/", "knowledge/100/"],
    ["asterisk", "knowledge/a*/", "knowledge/abc/"],
  ]) {
    test(`${name}: hides the folder, keeps its lookalike, and pages to the end`, async () => {
      paths = [
        `${sibling}1.md`,
        `${denied}1.md`,
        `${denied}2.md`,
        `${denied}3.md`,
        `${sibling}2.md`,
        `${denied}4.md`,
      ];
      for (const limit of [1, 2, 200]) {
        resetSyncAclCache();
        const { seen, cursors } = await drain([denied], limit);
        assert.deepEqual(seen, [`${sibling}1.md`, `${sibling}2.md`], `limit ${limit}`);
        assert.ok(cursors.every((cursor) => !cursor.includes("knowledge")), "a cursor names no path");
      }
    });
  }

  test("a plain prefix is still filtered in the query", async () => {
    paths = ["knowledge/hr/a.md", "knowledge/hr-public/b.md"];
    const { seen } = await drain(["knowledge/hr/"], 200);
    assert.deepEqual(seen, ["knowledge/hr-public/b.md"]);
    assert.deepEqual(pathFilters, [["not.like.knowledge/hr/%"]]);
  });

  test("a team without rules sends no path filter", async () => {
    paths = ["knowledge/a.md", "knowledge/b.md", "knowledge/c.md"];
    const { seen } = await drain([], 2);
    assert.deepEqual(seen, paths);
    assert.deepEqual(pathFilters, [[], []]);
  });
});
