begin;

select plan(8);

select has_table('amux', 'amuxc_document_trash', 'recycle bin table exists');
select has_function('amux', 'amuxc_restore_document_trash', 'restore RPC exists');
select has_function('amux', 'amuxc_purge_expired_document_trash', 'expiry purge RPC exists');

select ok(
  pg_get_functiondef('amux.amuxc_complete_delete(uuid,text,integer,uuid,text)'::regprocedure)
    like '%amuxc_document_trash%',
  'documents delete records a recycle-bin row'
);

insert into public.orgs(id,name) values ('00000000-0000-0210-0000-000000000001','Deployment fixture');
insert into auth.users(id,email,aud,role,instance_id) values
 ('00000000-0000-0210-0000-000000000201','receipt-admin@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000'),
 ('00000000-0000-0210-0000-000000000202','receipt-delegate@teamclu.test','authenticated','authenticated','00000000-0000-0000-0000-000000000000');
insert into amux.teams(id,slug,name,oid) values
 ('00000000-0000-0210-0000-000000000002','other-team','Other','00000000-0000-0210-0000-000000000001'),
 ('00000000-0000-0210-0000-000000000001','receipt-team','Deployment fixture','00000000-0000-0210-0000-000000000001');
insert into amux.actors(id,team_id,actor_type,user_id,display_name) values
 ('00000000-0000-0210-0000-000000000401','00000000-0000-0210-0000-000000000001','member','00000000-0000-0210-0000-000000000201','Receipt admin'),
 ('00000000-0000-0210-0000-000000000402','00000000-0000-0210-0000-000000000002','member','00000000-0000-0210-0000-000000000202','Receipt delegate');
insert into amux.members(id,status) values ('00000000-0000-0210-0000-000000000401','active'),('00000000-0000-0210-0000-000000000402','active');
insert into amux.team_workspace_config(team_id) values ('00000000-0000-0210-0000-000000000001') on conflict do nothing;
insert into amux.amuxc_files(id,team_id,path,updated_by,deleted,current_version) values ('00000000-0000-0210-0000-000000000501','00000000-0000-0210-0000-000000000001','documents/test','00000000-0000-0210-0000-000000000401',true,1);
insert into amux.amuxc_document_trash(id,team_id,file_id,original_path,content_hash,size,deleted_by,expires_at) values ('00000000-0000-0210-0000-000000000502','00000000-0000-0210-0000-000000000001','00000000-0000-0210-0000-000000000501','documents/test',repeat('0',64),1,'00000000-0000-0210-0000-000000000401',now()+interval '1 day');
set local role service_role;
select throws_ok($q$ select count(*) from amux.amuxc_restore_document_trash('00000000-0000-0210-0000-000000000001','00000000-0000-0210-0000-000000000502','00000000-0000-0210-0000-000000000402','documents/test') $q$,'42501','wrong team','foreign actor denied');
select is((select count(*) from amux.amuxc_restore_document_trash('00000000-0000-0210-0000-000000000001','00000000-0000-0210-0000-000000000502','00000000-0000-0210-0000-000000000401','documents/test')),1::bigint,'restore one document');
select throws_ok($q$ select count(*) from amux.amuxc_restore_document_trash('00000000-0000-0210-0000-000000000001','00000000-0000-0210-0000-000000000502','00000000-0000-0210-0000-000000000401','documents/test') $q$,'P0410','trash item is no longer recoverable','restore cannot replay');
reset role;
select ok(not has_function_privilege('anon','amux.amuxc_restore_document_trash(uuid,uuid,uuid,text)','execute'),'anonymous restore denied');
select * from finish();
rollback;
