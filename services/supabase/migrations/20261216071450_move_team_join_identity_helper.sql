-- The two Hangzhou environments have different definitions of this helper.
-- Move the existing function so both keep their existing body, owner and OID.
-- The exposed name becomes a non-privileged compatibility entry point, so
-- neither of the join RPCs has to be replaced or change ownership.
--
-- On Hangzhou dev only, the DBA must pre-create this schema owned by the
-- platform migration role. That login does not have database-level CREATE.
do $schema$
declare
  private_owner name;
begin
  select pg_get_userbyid(nspowner) into private_owner
    from pg_namespace where nspname = 'teamclu_private';
  if not found then
    if not has_database_privilege(current_user, current_database(), 'CREATE') then
      raise exception 'pre-create teamclu_private owned by % before applying the join helper migration', current_user
        using errcode = '42501';
    end if;
    create schema teamclu_private;
  elsif private_owner <> current_user then
    raise exception 'teamclu_private must be owned by the migration role %', current_user;
  end if;
end
$schema$;

revoke all on schema teamclu_private from public, anon, authenticated, service_role;

alter function amux.ensure_joiner_identity(uuid, uuid) set schema teamclu_private;
alter function teamclu_private.ensure_joiner_identity(uuid, uuid) set search_path = '';
revoke all on function teamclu_private.ensure_joiner_identity(uuid, uuid)
  from public, anon, authenticated;

-- A SQL-standard body binds the private function by OID at creation.
-- Authorized callers do not need USAGE on the private schema.
create function amux.ensure_joiner_identity(p_user_id uuid, p_org_id uuid)
returns void
language sql
security invoker
set search_path = ''
begin atomic
  select teamclu_private.ensure_joiner_identity(p_user_id, p_org_id);
end;

revoke all on function amux.ensure_joiner_identity(uuid, uuid) from public, anon, authenticated;
grant execute on function amux.ensure_joiner_identity(uuid, uuid) to service_role;

do $callers$
declare
  caller name;
begin
  for caller in
    select distinct pg_get_userbyid(proowner)
      from pg_proc
     where oid in ('amux.join_team_by_link(text)'::regprocedure,
                   'amux.join_public_team(uuid,uuid)'::regprocedure)
       and proowner <> current_user::regrole
  loop
    if caller not in ('teamclu_dev_member_join_owner', 'teamclu_dev_platform_function_owner') then
      raise exception 'unexpected join RPC owner %', caller;
    end if;
    if not has_function_privilege(caller, 'teamclu_private.ensure_joiner_identity(uuid,uuid)', 'EXECUTE') then
      raise exception 'join RPC owner % cannot execute the existing identity helper', caller;
    end if;
    execute format('grant execute on function amux.ensure_joiner_identity(uuid, uuid) to %I', caller);
  end loop;
end
$callers$;
