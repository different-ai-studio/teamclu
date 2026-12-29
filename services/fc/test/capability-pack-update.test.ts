import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { makeCapabilityPacksRepo } from "../src/lib/supabase-repo/capability-packs.js";

const TEAM = "00000000-0000-4000-8000-000000000001";
const ACTOR = "00000000-0000-4000-8000-000000000002";
const PACK = "00000000-0000-4000-8000-000000000003";

const connector = {
  connector_key: "wecom-cli",
  npm_package: "@wecom/cli",
  locked_version: "1.3.4",
  detect_bin: "wecom-cli",
  detect_args: ["--version"],
  min_version: "1.2.1",
  login_check_args: ["auth", "show"],
  login_args: ["auth", "login"],
  login_mode: "browser",
  source: "npm",
  registry_url: null,
};

/** The real pack migrations over stubs for the tables and helpers they use. */
async function setup() {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema amux;
    grant usage on schema amux to authenticated;
    create table amux.teams (id uuid primary key);
    create table amux.actors (id uuid primary key);
    create function amux.bump_updated_at() returns trigger language plpgsql as
      $$ begin new.updated_at := now(); return new; end $$;
    create function amux.is_team_member(uuid) returns boolean language sql as 'select true';
    create function amux.is_team_admin_or_owner(uuid) returns boolean language sql as
      $$ select current_setting('test.admin', true) = 'yes' $$;
    create function amux.current_actor_id_for_team(uuid) returns uuid language sql as
      $$ select '${ACTOR}'::uuid $$;`);
  for (const name of [
    "20261209090000_team_capability_packs.sql",
    "20261213090000_capability_pack_connector_login_mode.sql",
    "20261226090000_update_team_capability_pack.sql",
  ]) {
    await db.exec(
      await readFile(new URL(`../../supabase/migrations/${name}`, import.meta.url), "utf8"),
    );
  }
  await db.exec(`
    insert into amux.teams values ('${TEAM}');
    insert into amux.actors values ('${ACTOR}');
    insert into amux.team_capability_packs (id, team_id, slug, display_name, summary)
      values ('${PACK}', '${TEAM}', 'wecom', 'Old', 'old');
    insert into amux.team_capability_pack_skills values ('${PACK}', 'old-skill', 1);
    set test.admin = 'yes';
    set role authenticated;`);
  return db;
}

async function update(
  db: PGlite,
  patch: { name?: string; summary?: string; skills?: unknown[]; connectors?: unknown[] },
) {
  const { rows } = await db.query<{ ok: boolean }>(
    "select amux.update_team_capability_pack($1, $2, $3, $4, $5::jsonb, $6::jsonb) as ok",
    [
      PACK,
      ACTOR,
      patch.name ?? null,
      patch.summary ?? null,
      patch.skills ? JSON.stringify(patch.skills) : null,
      patch.connectors ? JSON.stringify(patch.connectors) : null,
    ],
  );
  return rows[0]!.ok;
}

async function state(db: PGlite) {
  const one = async (sql: string) => (await db.query<Record<string, any>>(sql)).rows;
  return {
    pack: (await one("select display_name, summary from amux.team_capability_packs"))[0],
    skills: (await one("select skill_slug from amux.team_capability_pack_skills order by 1")).map(
      (row) => row.skill_slug,
    ),
    connectors: await one("select * from amux.team_capability_pack_connectors"),
  };
}

test("an edit replaces what it names and leaves the rest", async () => {
  const db = await setup();
  try {
    assert.equal(await update(db, { connectors: [connector] }), true);
    let now = await state(db);
    assert.deepEqual(now.pack, { display_name: "Old", summary: "old" });
    assert.deepEqual(now.skills, ["old-skill"]);
    const { id: _id, pack_id, ...stored } = now.connectors[0]!;
    assert.equal(pack_id, PACK);
    assert.deepEqual(stored, connector);

    assert.equal(await update(db, { name: "New", summary: "", skills: [] }), true);
    now = await state(db);
    assert.deepEqual(now.pack, { display_name: "New", summary: "" });
    assert.deepEqual(now.skills, []);
    assert.equal(now.connectors.length, 1);
  } finally {
    await db.close();
  }
});

test("a failed edit keeps the previous skills and name", async () => {
  const db = await setup();
  try {
    await assert.rejects(
      update(db, {
        name: "New",
        skills: [{ skill_slug: "new-skill", skill_version: 2 }],
        connectors: [{ ...connector, locked_version: "latest" }],
      }),
      /locked_version/,
    );
    const now = await state(db);
    assert.equal(now.pack!.display_name, "Old");
    assert.deepEqual(now.skills, ["old-skill"]);
  } finally {
    await db.close();
  }
});

test("a member who is not an admin changes nothing", async () => {
  const db = await setup();
  try {
    await db.exec("set test.admin = 'no'");
    assert.equal(await update(db, { name: "New", skills: [] }), false);
    assert.deepEqual((await state(db)).skills, ["old-skill"]);
    await db.exec("reset role; set role anon");
    await assert.rejects(update(db, { name: "New" }), /permission denied/);
  } finally {
    await db.close();
  }
});

function repoWith(rpcResult: { data: unknown; error: unknown }) {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const tables: Record<string, unknown> = {
    team_capability_packs: { id: PACK, team_id: TEAM, slug: "wecom", display_name: "New" },
    team_capability_pack_installs: null,
  };
  const from = (table: string) => {
    const query: any = {
      select: () => query,
      eq: () => query,
      in: async () => ({ data: [], error: null }),
      maybeSingle: async () => ({ data: tables[table], error: null }),
    };
    // Anything else (update, delete, insert) is not part of an edit any more.
    return query;
  };
  const rpc = async (fn: string, args: Record<string, unknown>) => {
    if (fn === "current_team_role") return { data: "owner", error: null };
    calls.push({ fn, args });
    return rpcResult;
  };
  const repo = makeCapabilityPacksRepo({
    supabase: { from, rpc },
    resolveCallerActorForTeam: async () => ({ id: ACTOR }),
  });
  return { repo, calls };
}

test("the repository edits through one RPC and sends null for omitted fields", async () => {
  const { repo, calls } = repoWith({ data: true, error: null });
  await repo.updateTeamCapabilityPack(TEAM, "wecom", { displayName: "New", skills: [] });
  assert.deepEqual(calls, [
    {
      fn: "update_team_capability_pack",
      args: {
        p_pack_id: PACK,
        p_updated_by: ACTOR,
        p_display_name: "New",
        p_summary: null,
        p_skills: [],
        p_connectors: null,
      },
    },
  ]);
});

test("an edit the database refuses is a 403", async () => {
  const { repo } = repoWith({ data: false, error: null });
  await assert.rejects(
    repo.updateTeamCapabilityPack(TEAM, "wecom", { displayName: "New" }),
    (err: any) => err.statusCode === 403,
  );
});
