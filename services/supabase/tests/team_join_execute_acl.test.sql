-- Self-service join requires an authenticated user in both Hangzhou environments.
begin;

do $verify$
declare
  join_public_team regprocedure := 'amux.join_public_team(uuid,uuid)'::regprocedure;
begin
  if has_function_privilege('anon', join_public_team, 'EXECUTE')
     or not has_function_privilege('authenticated', join_public_team, 'EXECUTE')
     or not has_function_privilege('service_role', join_public_team, 'EXECUTE') then
    raise exception 'unexpected public-team join request ACL';
  end if;
end
$verify$;

rollback;
