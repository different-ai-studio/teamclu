begin;
select no_plan();
\i fixtures/app_api_1b.sql
select has_column('amux','app_secrets','id','secret identity exists');
select has_column('amux','app_api_callers','secret_id','caller reference exists');
select ok((select count(*)=1 and bool_and(not enabled) from amux.app_secret_mode),
 'expansion stays in compatibility mode');
select ok(has_table_privilege('service_role','amux.app_secret_mode','select')
 and not has_table_privilege('service_role','amux.app_secret_mode','insert,update,delete,truncate')
 and has_function_privilege('service_role','amux.backfill_app_secret_bindings()','execute'),
 'service can read mode and repeat backfill only');
select ok(bool_and(not has_table_privilege(r,'amux.app_secret_mode','select')
 and not has_table_privilege(r,'amux.app_secrets','select')
 and not has_function_privilege(r,'amux.backfill_app_secret_bindings()','execute')),
 'clients cannot read secrets or mode or backfill') from unnest(array['anon','authenticated']) r;

set local role service_role;
insert into amux.app_secrets(app_id,kind,ciphertext,updated_at)
 values(:'a','storage_token',gen_random_uuid()::text,'2024-01-01');
insert into amux.app_secrets(app_id,kind,ciphertext)
 values(:'a','storage_token',gen_random_uuid()::text)
 on conflict(app_id,kind) do update set ciphertext=excluded.ciphertext;
select id caller1 from amux.app_api_ensure_caller(:'env',:'a','first',gen_random_uuid()::text) \gset
select amux.backfill_app_secret_bindings();
reset role;
select ok((select count(*)=2 and bool_and(app_environment_id is null and encryption_version=1
 and credential_revision=1 and revoked_at is null) from amux.app_secrets)
 and (select secret_id is not null and app_environment_id is null from amux.app_api_callers where id=:'caller1'),
 'legacy writes retain identity before A1 without guessing an environment');
select throws_ok('delete from amux.app_secrets where kind like ''app_api_caller:%''',
 '23503',null,'unbound caller is protected even when the composite FK skips NULL');
select throws_ok('update amux.app_api_callers set secret_id=gen_random_uuid()',
 '23514',null,'unbound caller still checks its secret ID');
savepoint gateway_cleanup;
delete from amux.app_api_audit_events where environment_id=:'env';
delete from amux.app_api_environments where id=:'env';
select ok(not exists(select from amux.app_api_callers where id=:'caller1')
 and exists(select from amux.app_secrets where kind like 'app_api_caller:%'),'gateway cleanup leaves the original secret intact');
rollback to gateway_cleanup;
create temp table original as select id,updated_at,sha256(convert_to(ciphertext,'UTF8')) fingerprint from amux.app_secrets;
insert into amux.app_environments(app_id,name) values(:'a','initial') returning id ea \gset
insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
 values(:'a',:'ea','shadow','fixture');
savepoint backfill_first;
set local role service_role;
select amux.backfill_app_secret_bindings();
reset role;
select ok(exists(select from amux.app_api_callers c join amux.app_secrets s on s.id=c.secret_id
 where c.id=:'caller1' and c.app_environment_id=:'ea' and s.app_environment_id=:'ea'),
 'backfill binds the caller and its secret when A1 staging has not yet run');
rollback to backfill_first;
-- A1 staging can arrive before the next A2 backfill.
update amux.app_api_callers set app_environment_id=:'ea' where id=:'caller1';
set local role service_role;
select amux.backfill_app_secret_bindings();
select amux.backfill_app_secret_bindings();
reset role;
select ok(count(*)=2 and bool_and(s.app_environment_id=:'ea' and s.updated_at=o.updated_at
 and sha256(convert_to(s.ciphertext,'UTF8'))=o.fingerprint and s.encryption_version=1),
 'replay preserves UUIDs, ciphertext, version and timestamps') from original o join amux.app_secrets s using(id);

insert into amux.app_secrets(app_id,kind,ciphertext)
 select :'a',k,gen_random_uuid()::text from unnest(array['git_https_credential','oauth_client_secret',
 'database_password','action_token','cron_signing_key']) k;
select ok(count(*)=5 and bool_and(case when kind in ('git_https_credential','oauth_client_secret')
 then app_environment_id is null else app_environment_id is not distinct from :'ea'::uuid end),
 'only known runtime purposes bind to the initial environment') from amux.app_secrets where id not in (select id from original);
insert into amux.app_api_environments(name) values('second') returning id g2 \gset
select id caller2 from amux.app_api_ensure_caller(:'g2',:'a','second',gen_random_uuid()::text) \gset
select ok(count(distinct s.id)=2 and bool_and(s.app_environment_id=:'ea' and c.app_environment_id=:'ea'
 and c.app_id=s.app_id and c.secret_kind=s.kind and c.credential_revision=s.credential_revision),
 'two gateways retain independent callers') from amux.app_api_callers c join amux.app_secrets s on c.secret_id=s.id;
select throws_ok(format('update amux.app_api_callers set secret_id=(select secret_id from amux.app_api_callers where id=%L) where id=%L',
 :'caller1',:'caller2'),'23514',null,'cannot substitute another gateway secret');
select throws_ok('update amux.app_api_callers set secret_id=null','23514',null,'cannot detach secret');
select throws_ok('update amux.app_secrets set id=gen_random_uuid()','23514',null,'immutable UUID');
savepoint shifted;
insert into amux.app_environments(app_id,name) values(:'a','other') returning id other \gset
update amux.apps set default_environment_id=:'other' where id=:'a';
update amux.app_secrets set ciphertext=gen_random_uuid()::text where kind='action_token';
select is((select app_environment_id from amux.app_secrets where kind='action_token'),:'ea'::uuid,'default drift cannot redirect V1');
select throws_ok(format('update amux.app_secrets set app_environment_id=%L where kind=''action_token''',:'other'),
 '23514',null,'V1 cannot move to another environment');
rollback to shifted;
select throws_ok(format('update amux.app_secrets set app_environment_id=%L where kind=''git_https_credential''',:'ea'),
 '23514',null,'application secret cannot become environment scoped');
select throws_ok(format('insert into amux.app_secrets(app_id,kind,ciphertext,app_environment_id)
 values(%L,''action_token'',gen_random_uuid()::text,%L)',:'b',:'ea'),'23514',null,'cannot borrow another app environment');
select throws_ok('update amux.app_secrets set encryption_version=2','23514',null,'cannot relabel V1');
insert into amux.app_secrets(app_id,kind,ciphertext) values(:'a','unknown',gen_random_uuid()::text);
select amux.backfill_app_secret_bindings();
select ok((select app_environment_id is null from amux.app_secrets where kind='unknown'),'unknown V1 stays unbound');
select throws_ok(format('update amux.app_secrets set app_environment_id=%L where kind=''unknown''',:'ea'),
 '23514',null,'unknown purpose cannot acquire an environment');
select throws_ok('delete from amux.app_secrets where kind like ''app_api_caller:%''',
 '23503',null,'legacy cascade cannot silently delete caller');
delete from amux.apps where id=:'a';
select ok(not exists(select from amux.app_secrets where app_id=:'a')
 and not exists(select from amux.app_api_callers where app_id=:'a'),'compatibility app deletion still cascades');
select * from finish();
rollback;
