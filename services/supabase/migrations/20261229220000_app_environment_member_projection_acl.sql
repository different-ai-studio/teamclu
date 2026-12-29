-- CREATE OR REPLACE kept the original projection trigger's DEFINER.
-- A1's new INVOKER helpers may belong to a different migration role.
-- Preserve both owners and grant only missing edges in the call graph.
do $repair$
declare
  edge record;
  caller_role name;
begin
  for edge in
    select * from (values
      ('amux.trg_app_member_access_project()'::regprocedure,
       'amux.removed_environment_grantor(amux.app_member_access,amux.app_member_access)'::regprocedure),
      ('amux.trg_app_member_access_project()'::regprocedure,
       'amux.project_environment_member(uuid,uuid)'::regprocedure),
      ('amux.guard_frozen_environment()'::regprocedure,
       'amux.removed_environment_grantor(amux.app_member_access,amux.app_member_access)'::regprocedure)
    ) as dependencies(caller, helper)
  loop
    select r.rolname into strict caller_role
      from pg_catalog.pg_proc c
      join pg_catalog.pg_roles r on r.oid = c.proowner
      join pg_catalog.pg_proc h on h.oid = edge.helper
     where c.oid = edge.caller and c.prosecdef and c.prorettype = 'trigger'::regtype
       and not h.prosecdef;

    if not has_function_privilege(caller_role, edge.helper, 'EXECUTE') then
      if caller_role not in ('teamclu_dev_migration_owner', 'teamclu_migration_owner', 'teamclu_platform_admin') then
        raise exception 'Unexpected owner of %: %', edge.caller, caller_role;
      end if;
      execute format('grant execute on function %s to %I', edge.helper, caller_role);
      if not has_function_privilege(caller_role, edge.helper, 'EXECUTE') then
        raise exception 'Missing EXECUTE on % for %', edge.helper, caller_role;
      end if;
    end if;
  end loop;
end
$repair$;
