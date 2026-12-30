import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import type { ServiceRpc } from '../../src/lib/app-api/runtime-types.js';

// Test-only parameters (including strings with newlines). Never log statements, driver errors or keys.
function literal(value: unknown): string {
  if (value == null) return 'null';
  if (typeof value === 'number') {
    assert(Number.isSafeInteger(value));
    return String(value);
  }
  if (Array.isArray(value)) return 'ARRAY[' + value.map(literal).join(',') + ']';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return "'" + text.replaceAll("'", "''") + "'";
}

export async function platform(t: TestContext) {
  const proc = spawn('bash', [fileURLToPath(new URL('./apig-joint-db.sh', import.meta.url))], {
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, APP_API_SCOPED_LIVE: '1',
      APP_API_LIMA_CONFIG: process.env.APP_API_LIMA_CONFIG,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exit = once(proc, 'close');
  t.after(async () => {
    proc.stdin.end();
    const [code] = await exit;
    assert.equal(code, 0, 'PG runner and cleanup');
  });
  proc.stderr.on('data', (data) => {
    const code = String(data).match(/ERROR:\s+([0-9A-Z]{5}):/);
    if (code) t.diagnostic('SQLSTATE ' + code[1]);
  });
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const tag = randomUUID();
  let queue = Promise.resolve();
  function execute(sql: string): Promise<any> {
    const work = queue.then(async () => {
      proc.stdin.write(sql + '\n\\echo ' + tag + '\n');
      let result;
      for (;;) {
        const { value, done } = await lines.next();
        if (done) throw Error('Local database failed before result marker');
        if (value === tag) return result;
        if (value.startsWith(tag)) result = JSON.parse(value.slice(tag.length));
      }
    });
    queue = work.then(
      () => {},
      () => {},
    );
    return work;
  }
  async function query(sql: string, params: unknown[] = []): Promise<{ rows: any[] }> {
    const statement = sql
      .trim()
      .replace(/;$/, '')
      .replace(/\$(\d+)/g, (_, n) => literal(params[Number(n) - 1]));
    const rows = await execute(
      "select '" + tag + "'||coalesce(jsonb_agg(res),'[]')::text from (" + statement + ') res;',
    );
    return { rows };
  }
  async function transaction<T>(asService: boolean, run: () => Promise<T>) {
    await execute('begin;' + (asService ? 'set local role service_role;' : ''));
    try {
      const value = await run();
      await execute('commit;');
      return value;
    } catch (error) {
      await execute('rollback;').catch(() => {});
      throw error;
    }
  }
  const rpc: ServiceRpc = async (name, args) => {
    assert.match(name, /^app_api_[a-z0-9_]+$/);
    const fields = Object.entries(args).map(([field, value]) => {
      assert.match(field, /^[a-z_]+$/);
      return (
        field + '=>' + literal(value != null && typeof value === 'object' ? JSON.stringify(value) : value)
      );
    });
    const fn = 'amux.' + name + '(' + fields.join(',') + ')';
    return transaction(true, async () => {
      const rows = (
        await query(name.endsWith('_direct_claim') ? 'select * from ' + fn : 'select ' + fn + ' as result')
      ).rows;
      return name.endsWith('_direct_claim') ? rows : rows[0].result;
    });
  };
  const ids = await execute(String.raw`\set VERBOSITY verbose
begin;
\i fixtures/app_api_b1_entrypoints.psql
select no_plan();
create temp table b1_nonces(nonce text primary key);
create function pg_temp.b1_claim_nonce(n text) returns boolean language plpgsql as $$begin insert into b1_nonces values(n) on conflict do nothing;return found;end$$;
\set b1_unprovisioned true
\i fixtures/app_api_b1_inventory.sql
insert into amux.app_api_writer_scope values(session_user,:'env');
\i fixtures/app_api_b1_joint.psql
select '${tag}'||json_build_object('actorId',:'actor','teamId',:'team','gateway',:'env','callerAppId',:'a','targetAppId',:'b','operationId',:'op','path',:'path','at',:'ea','ap',:'ap','bp',:'eb','bt',:'bt')::text;
commit;`);
  assert.equal(ids.gateway, '00000000-0000-0010-0000-000000000101');
  return {
    query,
    execute,
    transaction,
    rpc,
    ids: ids as Record<
      | 'actorId'
      | 'teamId'
      | 'gateway'
      | 'callerAppId'
      | 'targetAppId'
      | 'operationId'
      | 'path'
      | 'at'
      | 'ap'
      | 'bp'
      | 'bt',
      string
    >,
  };
}
