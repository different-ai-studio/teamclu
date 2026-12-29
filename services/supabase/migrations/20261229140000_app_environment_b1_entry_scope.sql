-- A session survives normal deploys and pointer changes. A stop invalidates
-- it permanently, even if an operator later reactivates the same identity.
alter table amux.app_environments add column session_version integer not null default 0;
create function amux.invalidate_entry_sessions() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if (new.lifecycle,new.frozen) is distinct from (old.lifecycle,old.frozen)
    or (old.current_deployment_id is not null and new.current_deployment_id is null) then
    new.session_version:=old.session_version+1;
  end if;
  return new;
end $$;
create trigger invalidate_entry_sessions before update on amux.app_environments
  for each row execute function amux.invalidate_entry_sessions();

-- No caller-controlled defaults. A null target always resolves to the
-- immutable migration FK. current_deployment_id references verified_id.
create function amux.runtime_entry(p_app uuid,p_environment uuid,p_user uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  select jsonb_build_object('id',a.id,'app_environment_id',e.id,'initial_environment_id',m.initial_environment_id,
    'code',e.code,'session_version',e.session_version::text,'multi',a.multi_environment_enabled_at is not null,
    'function_naming_mode',a.function_naming_mode,'fc_function_name',a.fc_function_name,
    'fc_status',a.fc_status,'fc_endpoint',a.fc_endpoint,'infra_profile',a.infra_profile,
    'uses_app_code_domain',a.uses_app_code_domain,'app_code',a.app_code,'slug',a.slug,
    'custom_domain',case when e.id=m.initial_environment_id then source.custom_domain end,
    'custom_domain_verified_at',case when e.id=m.initial_environment_id then source.custom_domain_verified_at end,
    'org_id',a.org_id,'auth_mode',a.auth_mode,'auth_audience',a.auth_audience,'auth_scope',a.auth_scope,'auth_rules',a.auth_rules)
  from amux.app_environment_migrations m join amux.app_environments e on e.app_id=m.app_id
    and e.id=coalesce(p_environment,m.initial_environment_id)
    join amux.apps source on source.id=m.app_id
    cross join lateral amux.runtime_app(m.app_id,e.id) a
  where m.app_id=p_app and m.phase='active' and a.id=p_app and e.lifecycle='active' and not e.frozen
    and a.fc_status in ('live','awaiting_build','building','deploying','deploy_error') and nullif(a.fc_endpoint,'') is not null
    and (a.multi_environment_enabled_at is null or (e.current_deployment_id is not null
      and exists(select from amux.app_environment_bindings b where b.environment_id=e.id and b.purpose='function'
        and b.evidence->>'functionName'=a.fc_function_name)))
    and not coalesce((select frozen from amux.app_environment_cutovers where app_id=a.id order by generation desc limit 1),false)
    and not exists(select from amux.app_environment_drains where app_id=a.id)
    and not exists(select from amux.app_environment_operations where environment_id=e.id and kind='undeploy' and finished_at is null)
    and not exists(select from amux.app_lifecycle_operations where app_id=a.id and kind in ('undeploy','delete') and status<>'succeeded')
    and (p_user is null or e.id=m.initial_environment_id or exists(
      select from amux.actors x join amux.members u on u.id=x.id and u.status='active'
      where x.team_id=a.team_id and x.user_id=p_user and amux.effective_environment_role(x.id,a.id,e.id)<>'none'))
$$;
revoke all on function amux.runtime_entry(uuid,uuid,uuid),amux.invalidate_entry_sessions() from public,anon,authenticated;
grant execute on function amux.runtime_entry(uuid,uuid,uuid) to service_role;

-- Store only opaque session identifiers. Sliding renewal retains the same
-- identifier. Keep longer than APP_TTL_SECONDS (7 days). Expired entries can be removed on subsequent logout.
create table amux.app_environment_logouts (
  environment_id uuid references amux.app_environments(id) on delete cascade,
  session_id text not null,
  expires_at timestamptz not null,
  primary key(environment_id,session_id)
);
create index app_environment_logouts_expiry on amux.app_environment_logouts(expires_at);
alter table amux.app_environment_logouts enable row level security;
revoke all on amux.app_environment_logouts from public,anon,authenticated,service_role;
create function amux.entry_session_active(p_environment uuid,p_session text,p_logout boolean)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
begin
  if p_logout then
    delete from amux.app_environment_logouts where expires_at<now();
    insert into amux.app_environment_logouts values(p_environment,p_session,now()+interval '8 days')
      on conflict do nothing;
    return false;
  end if;
  return not exists(select from amux.app_environment_logouts where environment_id=p_environment and session_id=p_session);
end $$;
revoke all on function amux.entry_session_active(uuid,text,boolean) from public,anon,authenticated;
grant execute on function amux.entry_session_active(uuid,text,boolean) to service_role;
