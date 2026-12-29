-- Active target resolution deliberately ignores recycled environments. Mirror
-- environment_recycle's direct app and current target admin checks here, even
-- when the caller cannot open either default. Never expose batch internals.
create function amux.environment_recycle_bin(p_user uuid,p_app uuid)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare
  actor uuid;
  rights record;
begin
  select x.id into actor from amux.apps a
    join amux.app_environment_migrations m on m.app_id=a.id and m.phase='active'
    join amux.actors x on x.team_id=a.team_id and x.user_id=p_user
    where a.id=p_app and a.recycle_batch_id is null
      and (exists(select from amux.members where id=x.id and status='active')
        or exists(select from amux.agents where id=x.id and status='active'));
  if actor is null then raise exception 'not_found' using errcode='PT404'; end if;
  select * into rights from amux.app_access_for_user(p_app,p_user);
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  if rights.level is distinct from 'admin' or rights.delegated is not false or
      (rights.is_creator is not true and amux.environment_member_level(p_app,actor,p_user) is distinct from 'admin') then
    raise exception 'forbidden' using errcode='PT403';
  end if;

  return jsonb_build_object(
    'atCapacity',(select count(*)>=3 from amux.app_environments where app_id=p_app and lifecycle<>'purged'),
    'items',coalesce((select jsonb_agg(jsonb_build_object(
        'appEnvironmentId',e.id,'name',e.name,'purgeAfter',b.purge_after,
        'restorable',b.purge_after>statement_timestamp() and not e.frozen and not e.protected
      ) order by b.purge_after,e.id)
      from amux.app_environments e
      join amux.app_recycle_batches b on b.id=e.recycle_batch_id and b.app_id=e.app_id and b.environment_id=e.id
      left join amux.app_environment_permissions perm on perm.app_id=e.app_id
        and perm.app_environment_id=e.id and perm.member_id=actor
      where e.app_id=p_app and e.lifecycle='recycled' and b.state='recycled'
        and coalesce(perm.level,'admin')='admin'),'[]'::jsonb));
end $$;
revoke all on function amux.environment_recycle_bin(uuid,uuid) from public,anon,authenticated;
grant execute on function amux.environment_recycle_bin(uuid,uuid) to service_role;
