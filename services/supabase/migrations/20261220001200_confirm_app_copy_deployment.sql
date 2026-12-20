-- Keep authorization witnesses locked through the first-deploy confirmation.
create function amux.confirm_app_copy_deployment(p_app uuid, p_user uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  -- Take the write lock before the permission helper takes its share locks.
  perform 1 from amux.apps where id = p_app for update;
  if not found or not amux.app_copy_can_source(p_user, p_app) then
    return false;
  end if;
  update amux.apps set copy_deployment_pending = false
    where id = p_app and copy_deployment_pending;
  return true;
end;
$$;

revoke all on function amux.confirm_app_copy_deployment(uuid, uuid) from public, anon, authenticated;
grant execute on function amux.confirm_app_copy_deployment(uuid, uuid) to service_role;
