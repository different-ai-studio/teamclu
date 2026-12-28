-- A single snapshot pairs each override with its effective role and exact
-- optimistic write revision. Never expose the service's actor lookup to clients.
create function amux.list_app_environment_permissions(p_caller_user_id uuid,p_app_id uuid)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare
  a amux.apps;
  actor uuid;
  rights record;
  visible uuid[];
  blocked boolean;
begin
  select * into a from amux.apps where id=p_app_id and multi_environment_enabled_at is not null
    and exists(select from amux.app_environment_migrations where app_id=p_app_id and phase='active');
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  select x.id into actor from amux.actors x where x.user_id=p_caller_user_id and x.team_id=a.team_id
    and (exists(select from amux.members m where m.id=x.id and m.status='active')
      or exists(select from amux.agents g where g.id=x.id and g.status='active'));
  select * into rights from amux.app_access_for_user(a.id,p_caller_user_id);
  if actor is null or not found then raise exception 'not_found' using errcode='PT404'; end if;
  select array(select id from amux.app_environments where app_id=a.id and lifecycle='active'
    and amux.effective_environment_role(actor,a.id,id)<>'none') into visible;
  if cardinality(visible)=0 then raise exception 'not_found' using errcode='PT404'; end if;
  if rights.level<>'admin' or rights.delegated or (not rights.is_creator and
      amux.environment_member_level(a.id,actor,p_caller_user_id) is distinct from 'admin') then
    raise exception 'forbidden' using errcode='PT403';
  end if;
  blocked:=coalesce((select frozen from amux.app_environment_cutovers
    where app_id=a.id order by generation desc limit 1),false)
    or exists(select from amux.app_lifecycle_operations where app_id=a.id and kind='delete' and status<>'succeeded');
  return (select coalesce(jsonb_agg(jsonb_build_object(
      'appEnvironmentId',e.id,'name',e.name,'memberId',x.id,'level',coalesce(p.level,'inherit'),
      'effectiveRole',amux.effective_environment_role(x.id,a.id,e.id),
      'bindingRevision',e.binding_revision::text,'editable',not (blocked or e.frozen)
    ) order by e.name,e.id,x.id),'[]'::jsonb)
    from amux.app_environments e
    join amux.app_member_access m on m.app_id=e.app_id
    join amux.actors x on x.id=m.member_id and x.team_id=a.team_id
    left join amux.app_environment_permissions p on p.app_id=e.app_id and p.app_environment_id=e.id and p.member_id=x.id
    where e.app_id=a.id and e.id=any(visible) and x.user_id is not null
      and (x.user_id=a.created_by_user_id or amux.environment_member_level(a.id,x.id,x.user_id) is not null)
      and (exists(select from amux.members u where u.id=x.id and u.status='active')
        or exists(select from amux.agents g where g.id=x.id and g.status='active')));
end $$;
revoke all on function amux.list_app_environment_permissions(uuid,uuid) from public,anon,authenticated;
grant execute on function amux.list_app_environment_permissions(uuid,uuid) to service_role;
