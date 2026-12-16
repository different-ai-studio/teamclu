-- Verify the same private helper contract after upgrading either Hangzhou baseline.
begin;

do $verify$
declare
  private_helper regprocedure := 'teamclu_private.ensure_joiner_identity(uuid,uuid)'::regprocedure;
  compatibility_entry regprocedure := 'amux.ensure_joiner_identity(uuid,uuid)'::regprocedure;
  public_join regprocedure := 'amux.join_public_team(uuid,uuid)'::regprocedure;
  join_rpc regprocedure := 'amux.join_team_by_link(text)'::regprocedure;
  calling_owner regrole;
  request_role name;
begin
  if not (select prosecdef from pg_proc where oid = private_helper)
     or (select prosecdef from pg_proc where oid = compatibility_entry)
     or not ('search_path=""' = any((select proconfig from pg_proc where oid = private_helper)::text[])) then
    raise exception 'expected a private definer with an empty search path and an invoker compatibility entry';
  end if;

  foreach request_role in array array['anon', 'authenticated']::name[]
  loop
    if has_schema_privilege(request_role, 'teamclu_private', 'USAGE')
       or has_function_privilege(request_role, private_helper, 'EXECUTE')
       or has_function_privilege(request_role, compatibility_entry, 'EXECUTE') then
      raise exception 'request role % can access a private identity operation', request_role;
    end if;
  end loop;

  if has_function_privilege('anon', public_join, 'EXECUTE')
     or not has_function_privilege('authenticated', public_join, 'EXECUTE') then
    raise exception 'unexpected public-team join request ACL';
  end if;

  for calling_owner in select distinct proowner::regrole from pg_proc where oid in (join_rpc, public_join)
  loop
    if has_schema_privilege(calling_owner, 'teamclu_private', 'USAGE')
       and calling_owner::oid <> (select nspowner from pg_namespace where nspname = 'teamclu_private') then
      raise exception 'join owner % has direct access to the private schema', calling_owner;
    end if;
    if not has_function_privilege(calling_owner, private_helper, 'EXECUTE')
       or not has_function_privilege(calling_owner, compatibility_entry, 'EXECUTE') then
      raise exception 'join owner % cannot reach the private identity helper', calling_owner;
    end if;
  end loop;

  if not has_function_privilege('service_role', compatibility_entry, 'EXECUTE') then
    raise exception 'service_role lost the existing internal entry point';
  end if;

  -- The existing service-role caller reaches the moved helper with its
  -- original null-input semantics and without direct access to Auth tables.
  set local role service_role;
  perform amux.ensure_joiner_identity(null, null);
  reset role;
end
$verify$;

rollback;
