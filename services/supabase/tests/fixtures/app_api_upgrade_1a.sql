-- Isolated upgrade rehearsal only. On the 1A schema run this file, apply the
-- three 1B migrations, and invoke pg_temp.check_upgrade() in the same session.
\set ON_ERROR_STOP on
begin;
insert into public.orgs(id,name) values ('00000000-0000-0010-0000-000000000001','Deployment fixture');
insert into auth.users(id,email,aud,role,instance_id) values
 ('00000000-0000-0010-0000-000000000201','receipt-admin@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000'),
 ('00000000-0000-0010-0000-000000000202','receipt-delegate@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.teams(id,slug,name,oid) values
 ('00000000-0000-0010-0000-000000000001','receipt-team','Deployment fixture','00000000-0000-0010-0000-000000000001');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values
 ('00000000-0000-0010-0000-000000000401','00000000-0000-0010-0000-000000000001','member','00000000-0000-0010-0000-000000000201','Receipt admin'),
 ('00000000-0000-0010-0000-000000000402','00000000-0000-0010-0000-000000000001','member','00000000-0000-0010-0000-000000000202','Receipt delegate');
insert into amux.members(id,status) values ('00000000-0000-0010-0000-000000000401','active'),('00000000-0000-0010-0000-000000000402','active');
insert into amux.apps(id,team_id,created_by_actor_id,name,slug,type,org_id,app_code,fc_status,fc_endpoint,fc_function_name) values
 ('00000000-0000-0010-0000-000000000011','00000000-0000-0010-0000-000000000001','00000000-0000-0010-0000-000000000401',
  'Receipt A','receipt-a','static_web','00000000-0000-0010-0000-000000000001','a-7m2q9vx4n8p3','live','https://fixture.invalid','receipt-a'),
 ('00000000-0000-0010-0000-000000000012','00000000-0000-0010-0000-000000000001','00000000-0000-0010-0000-000000000401',
  'Receipt B','receipt-b','static_web','00000000-0000-0010-0000-000000000001','a-7m2q9vx4n8p4','live','https://fixture.invalid','receipt-b');
insert into amux.app_api_environments(id,name) values
 ('00000000-0000-0010-0000-000000000101','receipt-primary'),
 ('00000000-0000-0010-0000-000000000102','receipt-other');
do $$ begin
 perform amux.app_api_ensure_caller('00000000-0000-0010-0000-000000000101','00000000-0000-0010-0000-000000000011','receipt-enroll','synthetic ciphertext');
end $$;
insert into amux.app_api_signing_keys(environment_id,team_id,app_id,key_id,public_key_pem) values
 ('00000000-0000-0010-0000-000000000101','00000000-0000-0010-0000-000000000001','00000000-0000-0010-0000-000000000012',
  '00000000-0000-0010-0000-000000000012-v1',E'-----BEGIN PUBLIC KEY-----\npublic fixture\n-----END PUBLIC KEY-----');
insert into amux.app_delegations(delegate_user_id,principal_user_id) values
 ('00000000-0000-0010-0000-000000000202','00000000-0000-0010-0000-000000000201');

\i fixtures/app_api_deploy_commands.sql
update amux.app_api_signing_keys set deployed_revision=1,deployed_app_revision=repeat('b',40)
 where app_id='00000000-0000-0010-0000-000000000012';
select amux.app_api_stage_one_put_route('00000000-0000-0010-0000-000000000201','00000000-0000-0010-0000-000000000101',
 '00000000-0000-0010-0000-000000000012','00000000-0000-0010-0000-000000000501',0,
 '{"method":"GET","path":"/internal/api/v1/receipt","callerAppIds":["00000000-0000-0010-0000-000000000011"],"enabled":true}','route')->>'state';
create function pg_temp.snapshot_1a() returns bytea language sql as $$
 select sha256(convert_to(jsonb_build_array(
  (select jsonb_agg(r order by id) from amux.app_api_stage_one_routes r),
  (select jsonb_agg(c order by caller_app_id) from amux.app_api_stage_one_route_callers c),
  (select jsonb_agg(d order by operation_id) from amux.app_api_stage_one_deploy_receipts d),
  (select jsonb_agg(a order by id) from amux.app_api_audit_events a),
  amux.app_api_stage_one_publisher_source('00000000-0000-0010-0000-000000000101',100)
 )::text,'UTF8'));
$$;
create temp table baseline_1a as select pg_temp.snapshot_1a() digest;
create function pg_temp.check_upgrade() returns void language plpgsql as $$
begin
 if pg_temp.snapshot_1a() is distinct from (select digest from baseline_1a) then
  raise exception 'upgrade changed grants, receipts, audit or static publisher source';
 end if;
end $$;
