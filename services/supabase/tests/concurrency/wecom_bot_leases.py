"""Run with PG_BIN pointing to a local PostgreSQL 17 bin directory.

Add --baseline-only to run against the original migration and reproduce the race.
The test always starts a disposable cluster with Unix socket transport.
"""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile
import time


MIGRATIONS = Path(__file__).resolve().parents[2] / "migrations"
TEAM = "00000000-0000-0000-0000-000000000001"
ACTOR_A = "00000000-0000-0000-0000-000000000002"
ACTOR_B = "00000000-0000-0000-0000-000000000003"

FIXTURE = f"""
create role anon;
create role authenticated;
create role service_role;
create schema amux;
create schema auth;
grant usage on schema amux to authenticated;
create function auth.uid() returns uuid language sql stable as
  'select nullif(current_setting(''fixture.actor'', true), '''')::uuid';
create table amux.teams (id uuid primary key);
create table amux.actors (
  id uuid primary key,
  team_id uuid references amux.teams,
  actor_type text,
  display_name text
);
create function amux.current_actor_id_for_team(p_team uuid)
returns uuid language sql stable as
  'select id from amux.actors where id = auth.uid() and team_id = p_team';
create function amux.is_team_member(p_team uuid) returns boolean language sql stable as
  'select amux.current_actor_id_for_team(p_team) is not null';
insert into amux.teams values ('{TEAM}');
insert into amux.actors values
  ('{ACTOR_A}', '{TEAM}', 'agent', 'Agent A'), ('{ACTOR_B}', '{TEAM}', 'agent', 'Agent B');
"""


def claim(actor, device, force=False):
    return f"""
      set local statement_timeout = '15s';
      set local fixture.actor = '{actor}';
      set local role authenticated;
      select claimed, conflict, agent_actor_id, agent_display_name,
             device_id, held_by_this_device
        from amux.claim_wecom_bot_lease('{TEAM}', 'bot-concurrent', '{device}', {force});
    """


def wait_for(sql, query):
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        if sql(query) == "t":
            return
        time.sleep(0.05)
    raise AssertionError(f"database synchronization point did not occur: {query}")


def test_claims(psql, env, sql):
    with (
        subprocess.Popen(
            psql, env={**env, "PGAPPNAME": "lease_claim_a"}, text=True,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        ) as first,
        subprocess.Popen(
            psql, env={**env, "PGAPPNAME": "lease_claim_b"}, text=True,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        ) as second,
    ):
        try:
            first.stdin.write("begin;\n" + claim(ACTOR_A, "device-a"))
            first.stdin.flush()
            wait_for(sql, """
                select exists(select from pg_stat_activity
                  where application_name = 'lease_claim_a' and state = 'idle in transaction')
            """)
            second.stdin.write("begin;\n" + claim(ACTOR_B, "device-b") + "commit;\n")
            second.stdin.flush()
            wait_for(sql, """
                select exists(
                  select from pg_stat_activity a cross join pg_stat_activity b
                  where a.application_name = 'lease_claim_a'
                    and b.application_name = 'lease_claim_b'
                    and a.pid = any (pg_blocking_pids(b.pid))
                )
            """)
            a, _ = first.communicate("commit;\n", timeout=15)
            b, _ = second.communicate(timeout=15)
            assert first.returncode == second.returncode == 0
        finally:
            for proc in (first, second):
                if proc.poll() is None:
                    proc.kill()

    assert a.strip() == f"t|f|{ACTOR_A}|Agent A|device-a|t", a
    assert b.strip() == f"f|t|{ACTOR_A}|Agent A|device-a|f", (
        f"both sessions passed the first-claim check: A={a.strip()} B={b.strip()}"
    )
    holder = sql("select agent_actor_id, device_id from amux.wecom_bot_leases")
    assert holder == f"{ACTOR_A}|device-a", holder

    # A same-device claim renews the lease while preserving its original claim time.
    before = sql("select claimed_at, heartbeat_at from amux.wecom_bot_leases").split("|")
    assert sql(claim(ACTOR_A, "device-a")) == f"t|f|{ACTOR_A}|Agent A|device-a|t"
    after = sql("select claimed_at, heartbeat_at from amux.wecom_bot_leases").split("|")
    assert before[0] == after[0] and before[1] < after[1], (before, after)
    assert sql(claim(ACTOR_A, "device-other")) == f"f|t|{ACTOR_A}|Agent A|device-a|f"
    assert sql(claim(ACTOR_B, "device-b", force=True)) == f"t|f|{ACTOR_B}|Agent B|device-b|t"

    sql("update amux.wecom_bot_leases set heartbeat_at = now() - interval '10 minutes'")
    assert sql(claim(ACTOR_A, "device-a")) == f"t|f|{ACTOR_A}|Agent A|device-a|t"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline-only", action="store_true")
    args = parser.parse_args()
    pg_bin = Path(os.environ["PG_BIN"])
    env = {key: value for key, value in os.environ.items() if not key.startswith("PG")}
    version = subprocess.check_output([pg_bin / "postgres", "--version"], text=True).strip()
    if "PostgreSQL) 17." not in version:
        raise SystemExit(f"PostgreSQL 17 required, found {version}")
    with tempfile.TemporaryDirectory(prefix="wecom-lease-", dir="/tmp") as tmp:
        data = Path(tmp) / "data"
        ctl = [pg_bin / "pg_ctl", "-D", data, "-w"]
        subprocess.run(
            [pg_bin / "initdb", "-D", data, "-A", "trust", "--no-locale", "-U", "postgres"],
            env=env, check=True, stdout=subprocess.DEVNULL,
        )
        subprocess.run(
            ctl + ["-l", Path(tmp) / "pg.log", "-o", f"-k {tmp} -c listen_addresses=''", "start"],
            env=env, check=True, stdout=subprocess.DEVNULL,
        )
        try:
            psql = [
                pg_bin / "psql", "-XAtq", "-v", "ON_ERROR_STOP=1",
                "-h", tmp, "-U", "postgres", "-d", "postgres",
            ]

            def sql(query):
                return subprocess.check_output(psql + ["-c", query], env=env, text=True).strip()

            def apply(migration):
                subprocess.run(psql + ["-1", "-f", MIGRATIONS / migration], env=env, check=True)

            sql(FIXTURE)
            apply("20261219040000_wecom_bot_leases.sql")
            if not args.baseline_only:
                apply("20261220001500_fix_wecom_bot_lease_claim_race.sql")
            test_claims(psql, env, sql)
            print(f"{version}: competing first claims, renewal, force and expiration passed")
        finally:
            subprocess.run(ctl + ["-m", "immediate", "stop"], env=env, check=True,
                           stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    main()
