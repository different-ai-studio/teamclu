const assert = require('node:assert/strict');
const {compile} = require('../unified/compile.cjs');
const plan = text => compile(Buffer.from(text));

(async () => {
  for (const [sql, error] of [
    ['revoke all on function amux.a(),amux.b(int) from public', /split function/],
    ['grant execute on function amux.a(),amux.b(int) to service_role', /split function/],
    ['grant execute on function amux.a to public', /missing function signature/],
    ['grant execute on function amux.a() to teamclu_platform_function_owner with grant option', /plain EXECUTE/],
    ['grant select on amux.a to teamclu_platform_function_owner', /restricted/],
    ['set role teamclu_platform_admin', /control/],
    ['alter function amux.a() owner to service_role', /ownership/],
    ["create function auth.a() returns int language sql as 'select 1'", /qualified business/],
    ["create function amux.a() returns int language sql security definer as 'select 1'", /definer/],
  ]) await assert.rejects(plan(sql), error);

  const steps = await plan(`-- 中文测试
    create function amux.a(x uuid[], out z int) language sql as $$select 1;$$;
    comment on function amux.a(uuid[]) is 'do not rewrite teamclu_platform_function_owner';
    grant execute on function amux.a(uuid[]) to teamclu_platform_function_owner;
    revoke execute on function amux.b() from public;`);
  assert.deepEqual(steps.map(s=>s.op), ['create','comment','give','acl']);
  assert.equal(steps[0].sig,'amux.a(uuid[])');
  assert.match(steps[1].sql,/do not rewrite teamclu_platform_function_owner/);
  assert.deepEqual(steps[2],{op:'give',sig:'amux.a(uuid[])'});
  assert.equal(steps[3].sig,'amux.b()');
  console.log('PASS: compiler boundaries, mixed grants, signatures, role mapping');
})().catch(err=>{console.error(err);process.exitCode=1;});
