-- Before 20261231105000. Run as the migration role in a read-only transaction.
-- Compare the aggregate row counts to a privileged read of the same snapshot.
-- Effective ACLs do not establish which rows a policy permits to be locked.
do $check$
declare obj text; col text;
begin
  if current_user <> 'teamclu_migration_owner'
      or exists(select from pg_roles where rolname=current_user and (rolsuper or rolbypassrls))
      or not has_schema_privilege('amux','USAGE') or not has_schema_privilege('amux','CREATE')
      or not has_schema_privilege('service_role','amux','USAGE')
      or to_regclass('amux.app_api_origin_documents') is not null then
    raise exception 'unexpected migration identity, schema permissions or predecessor';
  end if;
  foreach obj in array array['actors','members','agents'] loop
    if not has_any_column_privilege('amux.'||obj,'UPDATE') then
      raise exception 'missing row lock privilege on amux.%',obj;
    end if;
  end loop;
  foreach obj in array array['app_api_stage_one_idempotency','app_api_jobs','app_api_key_jobs','app_api_scoped_key_jobs','app_api_stage_one_routes',
 'app_api_stage_one_route_callers','app_api_direct_routes','app_api_scoped_withdrawals',
 'app_api_withdrawal_queue','app_api_apig_gateways','app_api_environment_edges',
    'app_api_environment_identities','app_api_environments'] loop
    if not has_table_privilege('amux.'||obj,'SELECT') or row_security_active(('amux.'||obj)::regclass)
       or (obj in ('app_api_stage_one_idempotency','app_api_jobs','app_api_key_jobs','app_api_scoped_key_jobs','app_api_environments')
           and not has_table_privilege('amux.'||obj,'TRIGGER')) then
      raise exception 'missing retirement privileges or incomplete visibility on amux.%',obj;
    end if;
  end loop;
  for obj,col in select t,c from (values
    ('teams','id'),('teams','oid'),('app_links','team_id'),('app_links','app_id'),
    ('agents','id'),('agents','owner_member_id'),('agents','status'),
    ('members','id'),('members','status'),('actors','id'),('actors','user_id'),
    ('actors','team_id'),('actors','actor_type')) cols(t,c) loop
    if not has_column_privilege('amux.'||obj,col,'SELECT') then
      raise exception 'missing SELECT on amux.%.%',obj,col;
    end if;
  end loop;
  foreach obj in array array['app_api_environments','app_api_operations','app_secrets','app_api_apig_rules',
    'app_api_apig_routes','app_api_deploy_scopes'] loop
    if not exists(select from pg_class where oid=to_regclass('amux.'||obj)
        and relowner=current_user::regrole and relrowsecurity and not relforcerowsecurity) then
      raise exception 'check DDL owner and RLS on amux.%',obj;
    end if;
  end loop;
  foreach obj in array array['app_secret_mode','app_environments','app_environment_operations',
    'app_environment_fc_state','app_api_document_publications','app_api_apig_jobs',
    'app_api_environment_edges','app_api_apig_services'] loop
    if not has_table_privilege('amux.'||obj,'TRIGGER') then
      raise exception 'missing TRIGGER on amux.%',obj;
    end if;
  end loop;
  if not has_column_privilege('amux.app_environments','id','REFERENCES')
    or not has_column_privilege('amux.app_environment_operations','id','REFERENCES')
    or not has_column_privilege('amux.app_api_documents','app_id','REFERENCES')
    or not has_column_privilege('amux.app_api_documents','id','REFERENCES')
    or not has_table_privilege('amux.environment_gateway_dependencies','SELECT') then
    raise exception 'check foreign key and gateway view permissions';
  end if;
  foreach obj in array array[
    'app_api_b1_check(uuid,uuid,text,uuid,text,boolean)','app_api_b1_lock(uuid,uuid)',
    'app_api_b1_material(uuid)','app_api_b1_serving(uuid,uuid,uuid)',
    'app_api_b1_deployment(uuid,jsonb,text,uuid,jsonb)',
    'app_api_scoped_placement(uuid,uuid,uuid,uuid,uuid,uuid,text,text)',
    'app_api_resolve_environment_edge(uuid,uuid,uuid,uuid,uuid,uuid,text,text)',
    'app_api_apig_verified(uuid,uuid,uuid,text,bigint,bigint)',
    'app_api_apig_delivery(amux.app_api_environment_edges)','app_api_apig_material(uuid,bigint,uuid)',
    'app_api_apig_next(uuid,text,integer)','app_api_apig_claim(uuid,text,integer)'] loop
    if not exists(select from pg_proc where oid=to_regprocedure('amux.'||obj)
        and proowner=current_user::regrole) then
      raise exception 'missing or unexpected owner for amux.%',obj;
    end if;
  end loop;
  foreach obj in array array[
    'app_api_scoped_public_key(uuid,uuid,uuid)','app_api_b1_lock_edges(uuid,uuid)',
    'app_api_apig_current(uuid,bigint,uuid,boolean)','app_api_apig_context(amux.app_api_environment_edges)',
    'app_api_scoped_binding(uuid,uuid,uuid,text)','app_api_lock_grant_pair(uuid,uuid,uuid,uuid,uuid)',
    'app_api_catalog(uuid,text,uuid,uuid,jsonb)','app_api_stage_one_lock_admin(uuid,uuid)',
    'is_environment_secret(uuid,text)','guard_scoped_secret()','lock_environment_snapshots(uuid[],uuid[])',
    'read_environment_snapshot(uuid,uuid,uuid)','app_api_environment_admin(uuid,jsonb)',
    'app_api_actor(uuid,uuid,text)','operation_fence(amux.app_environment_operations)',
    'assert_environment_fence(uuid,uuid,uuid,bigint)','runtime_app(uuid,uuid)',
    'app_api_lock_environment_edge(uuid)','app_api_apig_old_entries_clear(uuid)',
    'app_api_apig_repair(uuid)','app_api_b1_recovery_valid(uuid,uuid,jsonb)'] loop
    if has_function_privilege(to_regprocedure('amux.'||obj),'EXECUTE') is not true then
      raise exception 'missing EXECUTE on amux.%',obj;
    end if;
  end loop;
end
$check$;

select (select count(id) from amux.teams) teams,
       (select count(app_id) from amux.app_links) links,
       (select count(id) from amux.actors) actors,
       (select count(id) from amux.members) members,
       (select count(id) from amux.agents) agents;
select c.relname,c.relrowsecurity,c.relforcerowsecurity,row_security_active(c.oid) filtered
from pg_class c where c.relnamespace='amux'::regnamespace
  and c.relname in ('teams','app_links','actors','members','agents')
order by c.relname;

-- Review both SELECT and UPDATE USING for FOR SHARE. A policy name or
-- unfiltered SELECT count alone cannot establish that the same rows lock.
with roles as (
  select current_user::regrole::oid as role_id
  union select proowner from pg_proc where oid='amux.app_api_catalog(uuid,text,uuid,uuid,jsonb)'::regprocedure
)
select role_id::regrole as checked_role,c.relname,pg_get_userbyid(c.relowner) as table_owner,
  has_table_privilege(role_id,c.oid,'SELECT') as table_read,
  has_any_column_privilege(role_id,c.oid,'UPDATE') as lock_acl,
  c.relrowsecurity,c.relforcerowsecurity,p.polname,p.polcmd,p.polpermissive,
  pg_get_expr(p.polqual,p.polrelid) as using_expression
from roles cross join pg_class c
left join pg_policy p on p.polrelid=c.oid and p.polcmd in ('*','r','w')
  and (0=any(p.polroles) or exists(select from unnest(p.polroles) r where pg_has_role(role_id,r,'USAGE')))
where c.relnamespace='amux'::regnamespace and c.relname in
  ('apps','teams','app_links','actors','members','agents','app_grants','app_delegations')
order by 1,2,8;
