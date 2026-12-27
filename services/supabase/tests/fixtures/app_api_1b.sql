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
 ('00000000-0000-0010-0000-000000000101','receipt-primary');
\set env '00000000-0000-0010-0000-000000000101'
\set team '00000000-0000-0010-0000-000000000001'
\set admin '00000000-0000-0010-0000-000000000201'
\set a '00000000-0000-0010-0000-000000000011'
\set b '00000000-0000-0010-0000-000000000012'
\set teams '{00000000-0000-0010-0000-000000000001}'
create function pg_temp.enroll(role_name text, request_key text, secret text default 'test-sealed')
returns jsonb language sql as $$
 select amux.app_api_enroll_role('00000000-0000-0010-0000-000000000101',
 '00000000-0000-0010-0000-000000000012','00000000-0000-0010-0000-000000000201',
 '{00000000-0000-0010-0000-000000000001}',role_name,request_key,case when role_name='caller' then secret end);
$$;
