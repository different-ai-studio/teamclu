-- An agent's source context survives default changes and HEAD advancement.
-- Retain invalidated pins for history. Never silently repurpose the session.
create table amux.app_environment_work_sessions (
  session_id uuid primary key references amux.sessions(id) on delete cascade,
  app_id uuid not null,
  environment_id uuid not null,
  repository_id text not null check (length(repository_id)>0),
  branch text not null,
  binding_revision bigint not null,
  foreign key (app_id,environment_id) references amux.app_environments(app_id,id) on delete cascade
);
alter table amux.app_environment_work_sessions enable row level security;
revoke all on amux.app_environment_work_sessions from public,anon,authenticated,service_role;

-- scoped_app_agent_enable locks the same session row. Cover legacy upserts
-- and permanent action scopes too, including a disabled former main session.
create function amux.reject_work_as_main() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform from amux.sessions where id=new.session_id for update;
  if exists(select from amux.app_environment_work_sessions where session_id=new.session_id) then
    raise exception 'work_session' using errcode='23505';
  end if;
  return new;
end $$;
revoke all on function amux.reject_work_as_main() from public,anon,authenticated,service_role;
create trigger reject_work_as_main before insert or update of session_id on amux.app_agent_sessions
  for each row execute function amux.reject_work_as_main();
create trigger reject_work_as_main before insert or update of session_id on amux.action_session_scopes
  for each row execute function amux.reject_work_as_main();

-- p_source is internal forge evidence. Null performs only the membership
-- and target preflight. Reacquire all locks after the external lookup.
create function amux.app_work_binding(
  p_user uuid,p_app uuid,p_session uuid,p_environment uuid,p_source jsonb
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  team uuid;
  actor uuid;
  pin amux.app_environment_work_sessions;
  target uuid;
  src jsonb;
begin
  select team_id into team from amux.apps where id=p_app for update;
  perform from amux.sessions where id=p_session and app_id=p_app and team_id=team
    and archived_at is null for update;
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  select a.id into actor from amux.session_participants p join amux.actors a on a.id=p.actor_id
    where p.session_id=p_session and a.team_id=team and a.user_id=p_user
      and (exists(select from amux.members where id=a.id and status='active' for share)
        or exists(select from amux.agents where id=a.id and status='active' for share)) for share;
  if not found or not exists(select from amux.app_access_for_user(p_app,p_user)) then
    raise exception 'not_found' using errcode='PT404';
  end if;
  if exists(select from amux.app_agent_sessions where session_id=p_session)
    or exists(select from amux.action_session_scopes where session_id=p_session)
    or exists(select from amux.app_actions where session_id=p_session) then
    raise exception 'runtime_session' using errcode='PT409';
  end if;
  select * into pin from amux.app_environment_work_sessions where session_id=p_session;
  target:=coalesce(p_environment,pin.environment_id);
  if target is null then return null; end if;
  src:=amux.read_app_environment_source(p_user,p_app,target);
  if not exists(select from amux.app_access_for_user(p_app,p_user) where level in ('admin','write'))
    or coalesce(amux.effective_environment_role(actor,p_app,target),'none') not in ('admin','write') then
    raise exception 'forbidden' using errcode='PT403';
  end if;
  if exists(select from amux.app_environment_drains where app_id=p_app)
    or coalesce((select frozen from amux.app_environment_cutovers where app_id=p_app order by generation desc limit 1),false)
    or exists(select from amux.app_lifecycle_operations where app_id=p_app and status<>'succeeded')
    or exists(select from amux.app_environment_operations where environment_id=target and kind='undeploy' and finished_at is null)
    or (pin.session_id is not null and (pin.app_id,pin.environment_id,pin.branch,pin.binding_revision::text)
        is distinct from (p_app,target,src->>'branch',src->>'bindingRevision')) then
    raise exception 'stale_work_binding' using errcode='PT409';
  end if;
  if p_source is not null then
    if p_environment is null or nullif(p_source->>'repositoryId','') is null
      or (p_source->>'branch',p_source->>'bindingRevision') is distinct from (src->>'branch',src->>'bindingRevision')
      or (pin.session_id is not null and pin.repository_id<>p_source->>'repositoryId') then
      raise exception 'stale_work_source' using errcode='PT409';
    end if;
    if pin.session_id is null then
      insert into amux.app_environment_work_sessions
        values(p_session,p_app,target,p_source->>'repositoryId',src->>'branch',(src->>'bindingRevision')::bigint)
        returning * into pin;
    end if;
  end if;
  if pin.session_id is null then return null; end if;
  return jsonb_build_object('sessionId',p_session,'appId',p_app,'appEnvironmentId',target,
    'repositoryId',pin.repository_id,'branch',pin.branch,'bindingRevision',pin.binding_revision::text);
end $$;
revoke all on function amux.app_work_binding(uuid,uuid,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function amux.app_work_binding(uuid,uuid,uuid,uuid,jsonb) to service_role;
