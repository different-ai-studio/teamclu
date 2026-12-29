-- Run independently after closing the original owner's DDL window.
-- Compare the ledger with the signed release manifest separately. A manual
-- entrypoint swap must never create a migration record.
do $postcheck$
declare
  legacy oid:='teamclu_platform_admin'::regrole;
  scoped oid:='teamclu_migration_owner'::regrole;
  svc oid:='service_role'::regrole;
  p record;
begin
  if has_schema_privilege(legacy,'amux','create')
    or not has_schema_privilege(legacy,'amux','usage')
    or not has_schema_privilege(scoped,'amux','usage')
    -- Permit only the existing direct SET-only runner path, or no membership.
    or (pg_has_role(scoped,legacy,'member') or pg_has_role(legacy,scoped,'usage')
    or exists(select from pg_auth_members m where m.member=legacy
      and ((m.roleid=scoped and (m.inherit_option or m.admin_option or not m.set_option))
        or (m.roleid<>scoped and pg_has_role(m.roleid,scoped,'member')))))
    or exists(select from pg_roles where oid in (legacy,scoped) and (rolsuper or rolbypassrls))
    or not has_table_privilege(scoped,'amux.environment_gateway_dependencies','select')
    or not has_function_privilege(scoped,'amux.lock_environment_snapshots(uuid[],uuid[])','execute')
    or not has_function_privilege(scoped,'amux.read_environment_snapshot(uuid,uuid,uuid)','execute')
    or not has_function_privilege(scoped,'amux.environment_operation(uuid,uuid,uuid,text,jsonb)','execute')
    or not has_function_privilege(scoped,'amux.assert_environment_fence(uuid,uuid,uuid,bigint)','execute')
    or not has_function_privilege(scoped,'amux.operation_fence(amux.app_environment_operations)','execute')
    then raise exception 'b1_owner_postcheck' using errcode='42501'; end if;
  if not exists(select from pg_class where oid='amux.app_api_deploy_scopes'::regclass
      and relowner=scoped and relrowsecurity and not relforcerowsecurity)
    or exists(select from unnest(array[
        'amux.app_api_b1_receipts','amux.app_api_b1_nonces','amux.app_api_b1_denials',
        'amux.app_api_scoped_withdrawals','amux.app_api_identity_retirements',
        'amux.app_api_scoped_key_jobs','amux.app_api_scoped_placements',
        'amux.app_api_environment_identities','amux.app_api_environment_edges']) t
      join pg_class c on c.oid=t::regclass
      where c.relowner<>scoped or not c.relrowsecurity or c.relforcerowsecurity)
    or exists(select from unnest(array[legacy,svc,'anon'::regrole::oid,'authenticated'::regrole::oid]) r
      cross join unnest(array['amux.app_api_deploy_scopes','amux.app_api_b1_receipts','amux.app_api_b1_nonces','amux.app_api_b1_denials']) t
      where has_table_privilege(r,t,'select,insert,update,delete,truncate,references,trigger'))
    then raise exception 'b1_scope_postcheck' using errcode='42501'; end if;
  -- The legacy definer must still see the active operation and be able to
  -- finish it through RLS. A permissive policy is necessary but cannot
  -- prove its predicate covers the correct rows. Verify real calls too.
  if exists(select from unnest(array['amux.apps','amux.app_environments',
       'amux.app_environment_operations','amux.app_environment_deployments',
       'amux.app_environment_runtime','amux.app_environment_variables']) t
    join pg_class c on c.oid=t::regclass
    where not has_table_privilege(legacy,c.oid,'select') or not has_table_privilege(legacy,c.oid,'update')
      or not c.relrowsecurity or (c.relowner<>legacy and not exists(
        select from pg_policy pol where pol.polrelid=c.oid and pol.polpermissive
         and pol.polcmd='*' and (legacy=any(pol.polroles) or 0=any(pol.polroles)))))
    or not has_function_privilege(legacy,'amux.read_environment_snapshot(uuid,uuid,uuid)','execute')
    or not has_function_privilege(legacy,'amux.assert_initial_environment_fence(uuid,uuid,uuid,bigint)','execute')
    or not has_function_privilege(legacy,'amux.operation_fence(amux.app_environment_operations)','execute')
    or not has_function_privilege(legacy,'amux.bind_environment_result(uuid,bigint,amux.apps,jsonb)','execute')
    or not has_table_privilege(legacy,'amux.environment_gateway_dependencies','select')
    then raise exception 'b1_legacy_postcheck' using errcode='42501'; end if;

  if not exists(select from pg_trigger where tgrelid='amux.app_environment_operations'::regclass
    and tgname='b1_require_ack' and tgfoid='amux.app_api_b1_require_ack()'::regprocedure and tgenabled in ('O','A'))
    or not exists(select from pg_trigger where tgrelid='amux.app_environment_registrations'::regclass
    and tgname='b1_guard_registration' and tgfoid='amux.app_api_b1_guard_registration()'::regprocedure and tgenabled in ('O','A'))
  then raise exception 'b1_guard_postcheck' using errcode='42501'; end if;
  for p in select f.*,expected.* from (values
    ('amux.environment_operation(uuid,uuid,uuid,text,jsonb)',legacy,svc,true,'7880aecd7635176b8381a60c68bcab7c'),
    ('amux.assert_environment_fence(uuid,uuid,uuid,bigint)',legacy,svc,true,'a32635ab00efbddaaa4e963d57137681'),
    ('amux.app_api_b1_denial_challenges(uuid,uuid)',scoped,svc,true,null),
    ('amux.app_api_b1_confirm_denial(jsonb,jsonb,jsonb)',scoped,svc,true,null),
    ('amux.app_api_b1_record(uuid,jsonb)',scoped,legacy,true,null),
    ('amux.app_api_b1_material(uuid)',scoped,null,true,null),
    ('amux.app_api_b1_recovery_valid(uuid,uuid,jsonb)',scoped,null,false,null),
    ('amux.app_api_b1_deployment(uuid,jsonb,text,uuid,jsonb)',scoped,svc,true,null),
    ('amux.app_api_b1_serving(uuid,uuid,uuid)',scoped,svc,true,null),
    ('amux.app_api_b1_pin_origin()',scoped,null,true,null),
    ('amux.app_api_b1_claim_nonce(uuid)',scoped,svc,true,null),
    ('amux.app_api_b1_grant_status(uuid,uuid,uuid,uuid)',scoped,svc,true,null),
    ('amux.app_api_b1_withdrawal_scope(uuid)',scoped,svc,true,null),
    ('amux.app_api_b1_lock(uuid,uuid)',scoped,legacy,true,null),
    ('amux.app_api_b1_scope_allowed(uuid,uuid,text,uuid)',scoped,legacy,true,null),
    ('amux.app_api_b1_scope_allowed(uuid,uuid,text,uuid,text)',scoped,legacy,true,null),
    ('amux.app_api_b1_withdrawal_ack(jsonb,uuid)',scoped,svc,true,null),
    ('amux.app_api_b1_guard_registration()',scoped,null,true,null),
    ('amux.app_api_b1_require_ack()',scoped,null,true,null),
    ('amux.app_api_b1_check(uuid,uuid,text,uuid,text,boolean)',scoped,null,false,null),
    ('amux.app_api_b1_lock_edges(uuid,uuid)',scoped,null,false,null)
  ) expected(signature,owner_id,caller,definer,definition_md5)
  join pg_proc f on f.oid=expected.signature::regprocedure loop
    if p.proowner<>p.owner_id or p.prosecdef<>p.definer
      or p.proconfig is distinct from array['search_path=pg_catalog']
      or (p.definition_md5 is not null and md5(pg_get_functiondef(p.oid))<>p.definition_md5)
      or (p.caller is not null and not has_function_privilege(p.caller,p.oid,'execute'))
      or exists(select from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        where a.grantee<>p.proowner and not (a.grantee=scoped and not a.is_grantable and p.oid in (
          'amux.environment_operation(uuid,uuid,uuid,text,jsonb)'::regprocedure,
          'amux.assert_environment_fence(uuid,uuid,uuid,bigint)'::regprocedure))
          and (a.grantee is distinct from p.caller or a.is_grantable))
      or exists(select from unnest(array[legacy,svc,'anon'::regrole::oid,'authenticated'::regrole::oid]) r
        where r<>p.proowner and r is distinct from p.caller and has_function_privilege(r,p.oid,'execute'))
      then raise exception 'b1_function_postcheck %',p.signature using errcode='42501'; end if;
  end loop;
end $postcheck$;

select oid::regprocedure as signature,pg_get_userbyid(proowner) as owner,
  md5(pg_get_functiondef(oid)) as definition_md5,prosecdef,proconfig,proacl
from pg_proc where pronamespace='amux'::regnamespace
  and (proname in ('environment_operation','assert_environment_fence') or starts_with(proname,'app_api_b1_'))
order by oid::regprocedure::text;
