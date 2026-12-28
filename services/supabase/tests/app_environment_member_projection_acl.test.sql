begin;
select plan(5);

with dependencies(caller, helper) as (values
  ('amux.trg_app_member_access_project()', 'amux.removed_environment_grantor(amux.app_member_access,amux.app_member_access)'),
  ('amux.trg_app_member_access_project()', 'amux.project_environment_member(uuid,uuid)'),
  ('amux.guard_frozen_environment()', 'amux.removed_environment_grantor(amux.app_member_access,amux.app_member_access)')
)
select ok(c.prosecdef and not h.prosecdef and has_function_privilege(c.proowner,h.oid,'EXECUTE'),
          caller || ' owner can invoke ' || helper)
from dependencies join pg_proc c on c.oid=caller::regprocedure
join pg_proc h on h.oid=helper::regprocedure;

select ok(not exists (
  select from unnest(array['anon','authenticated','service_role']) r
  where has_function_privilege(r,helper::regprocedure,'EXECUTE')
), 'no direct API or PUBLIC execution of ' || helper)
from (values ('amux.removed_environment_grantor(amux.app_member_access,amux.app_member_access)'),
             ('amux.project_environment_member(uuid,uuid)')) helpers(helper);

select * from finish();
rollback;
