create function amux.frozen_guard_user_exists(p_id uuid) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
begin
  if pg_trigger_depth() < 2 then
    raise exception 'nested cleanup only' using errcode='42501';
  end if;
  return exists(select from auth.users where id=p_id);
end
$$;
revoke all on function amux.frozen_guard_user_exists(uuid) from public, anon, authenticated, service_role;
grant execute on function amux.frozen_guard_user_exists(uuid) to teamclu_migration_owner;
