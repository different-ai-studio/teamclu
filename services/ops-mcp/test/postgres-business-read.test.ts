import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import postgres from 'postgres';
import { createPostgresBusinessRead } from '../src/postgres-business-read.js';

const databaseUrl = process.env.OPS_MCP_TEST_BUSINESS_READ_DATABASE_URL;

describe('PostgreSQL business reader', { skip: !databaseUrl }, () => {
  const reader = 'teamclu_dev_ops_mcp_reader';
  let owner: postgres.Sql;
  let db: ReturnType<typeof createPostgresBusinessRead>;

  before(async () => {
    const url = new URL(databaseUrl!);
    assert.ok(url.pathname.endsWith('_test'), 'Use a disposable PostgreSQL instance and a database ending in _test');
    owner = postgres(databaseUrl!, { onnotice: () => {} });
    await owner.begin(async (sql) => {
      await sql`create role teamclu_dev_ops_mcp_reader login`;
      await sql`alter role teamclu_dev_ops_mcp_reader set default_transaction_read_only = on`;
      await sql`create schema mcp_business_fixture`;
      await sql`grant usage on schema mcp_business_fixture to teamclu_dev_ops_mcp_reader`;
      await sql`alter default privileges in schema mcp_business_fixture grant select on tables to teamclu_dev_ops_mcp_reader`;
      await sql`create table mcp_business_fixture.teams (id integer primary key, name text)`;
      await sql`insert into mcp_business_fixture.teams values (1, 'Raw business text')`;
      await sql`alter table mcp_business_fixture.teams add column active boolean default true`;
      await sql`alter table mcp_business_fixture.teams enable row level security`;
      await sql`create policy ops_read on mcp_business_fixture.teams for select to teamclu_dev_ops_mcp_reader using (true)`;
      await sql`create table mcp_business_fixture.new_table (id integer primary key)`;
      await sql`insert into mcp_business_fixture.new_table values (100)`;
    });
    url.username = reader;
    url.password = '';
    db = createPostgresBusinessRead(url.href, reader);
  });

  after(async () => {
    await owner?.end();
  });

  for (const login of ['teamclu_prod_ops_mcp_reader', 'teamclu_ops_mcp_reader']) {
    it(`checks the exact login and enforces read-only access for ${login}`, async () => {
      const url = new URL(databaseUrl!);
      url.username = login;
      url.password = '';
      await owner.begin(async (sql) => {
        await sql`create role ${sql(login)} login`;
        await sql`alter role ${sql(login)} set default_transaction_read_only = on`;
        await sql`grant usage on schema mcp_business_fixture to ${sql(login)}`;
        await sql`grant select on mcp_business_fixture.new_table to ${sql(login)}`;
      });
      const client = createPostgresBusinessRead(url.href, login);
      await client.checkReady();
      await assert.rejects(createPostgresBusinessRead(url.href, reader).checkReady(), /not read-only/);
      const result = await client.tool.call({ query: 'select id from mcp_business_fixture.new_table' });
      assert.equal(result.content[0]?.type, 'text');
      assert.match(result.content[0]?.text ?? '', /{"id":100}/);
      const write = await client.tool.call({ query: 'delete from mcp_business_fixture.new_table returning id' });
      assert.equal(write.isError, true);
    });
  }

  it('reads business tables and new columns through the dedicated identity', async () => {
    await db.checkReady();
    const result = await db.tool.call({ query: 'select * from mcp_business_fixture.teams;' });
    assert.equal(result.isError, undefined);
    assert.equal(result.content[0]?.type, 'text');
    assert.match(result.content[0]?.text ?? '', /{"id":1,"name":"Raw business text","active":true}/);
    assert.match(result.content[0]?.text ?? '', /<untrusted-data-/);
    const newTable = await db.tool.call({ query: 'select id from mcp_business_fixture.new_table' });
    assert.equal(newTable.isError, undefined);
    assert.match(newTable.content[0]?.type === 'text' ? newTable.content[0].text : '', /{"id":100}/);
  });

  it('rejects writes and multiple statements and continues serving queries', async () => {
    const unsafe = [
      "update mcp_business_fixture.teams set name = 'changed' returning id",
      "with write as (delete from mcp_business_fixture.teams returning id) select * from write",
      "select 1; update mcp_business_fixture.teams set name = 'changed'",
    ];
    for (const query of unsafe) {
      assert.equal((await db.tool.call({ query })).isError, true);
    }
    const result = await db.tool.call({ query: 'select name from mcp_business_fixture.teams' });
    assert.equal(result.isError, undefined);
    assert.match(result.content[0]?.type === 'text' ? result.content[0].text : '', /Raw business text/);
  });

  it('blocks startup when write access is granted by mistake', async () => {
    await owner`grant update on mcp_business_fixture.teams to teamclu_dev_ops_mcp_reader`;
    try {
      await assert.rejects(db.checkReady(), /role is not read-only/);
    } finally {
      await owner`revoke update on mcp_business_fixture.teams from teamclu_dev_ops_mcp_reader`;
    }
  });

  it('blocks startup when the reader can execute a routine outside system schemas', async () => {
    await owner`create function mcp_business_fixture.test_read() returns integer language sql as 'select 1'`;
    try {
      await assert.rejects(db.checkReady(), /role is not read-only/);
    } finally {
      await owner`drop function mcp_business_fixture.test_read()`;
    }
  });
});
