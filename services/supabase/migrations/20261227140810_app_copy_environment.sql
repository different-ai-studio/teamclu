-- Copy restores a database before publishing an app. Old in-flight jobs have
-- no pin and must finish on their original app_code path, even after enable.
alter table amux.app_copy_jobs
  add column target_naming_mode text,
  add column target_environment_id uuid unique,
  add constraint app_copy_environment_pin check (
    (coalesce(target_naming_mode,'app_code')='app_code' and target_environment_id is null)
    or (target_naming_mode is not distinct from 'environment_code' and target_environment_id is not null)
  );

create function amux.pin_copy_environment() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_op='UPDATE' then
    if (new.target_app_id,new.target_org_id,new.target_slug,new.target_naming_mode,new.target_environment_id)
       is distinct from (old.target_app_id,old.target_org_id,old.target_slug,old.target_naming_mode,old.target_environment_id) then
      raise exception 'immutable copy database target' using errcode='23514';
    end if;
  elsif (select enabled from amux.app_environment_creation where singleton for share) then
    new.target_naming_mode:='environment_code';
    new.target_environment_id:=gen_random_uuid();
  else
    new.target_naming_mode:='app_code';
    new.target_environment_id:=null;
  end if;
  return new;
end $$;
revoke all on function amux.pin_copy_environment() from public,anon,authenticated,service_role;
create trigger pin_copy_environment before insert or update on amux.app_copy_jobs
  for each row execute function amux.pin_copy_environment();

create or replace function amux.choose_initial_environment_mode() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare job amux.app_copy_jobs%rowtype;
begin
  if new.function_naming_mode='environment_code' then
    raise exception 'server-controlled naming mode' using errcode='42501';
  end if;
  select * into job from amux.app_copy_jobs where target_app_id=new.id;
  if found then
    if job.status<>'running' or job.stage<>'verified' or
      (new.workspace_id,new.org_id,new.slug,new.team_id,new.created_by_actor_id) is distinct from
      (job.target_workspace_id,job.target_org_id,job.target_slug,job.target_team_id,job.target_actor_id) then
      raise exception 'reserved copy target' using errcode='42501';
    end if;
    -- The following invoker trigger guard_app_copy_flags also rejects a
    -- client trying to claim a verified reservation via a direct insert.
    new.copy_deployment_pending:=true;
    new.function_naming_mode:=coalesce(job.target_naming_mode,'app_code');
  elsif (select enabled from amux.app_environment_creation where singleton for share) then
    new.function_naming_mode:='environment_code';
  end if;
  return new;
end $$;

-- Keep the bounded code collision retry. UUID collisions must fail instead
-- of silently creating another physical target.
create or replace function amux.insert_app_environment(p_app_id uuid,p_name text,p_branch text) returns uuid
language plpgsql set search_path=pg_catalog as $$
declare env_id uuid;
begin
  select target_environment_id into env_id from amux.app_copy_jobs
    where target_app_id=p_app_id and status='running' and stage='verified';
  env_id:=coalesce(env_id,gen_random_uuid());
  for attempt in 1..8 loop
    insert into amux.app_environments(id,app_id,name,branch) values (env_id,p_app_id,p_name,p_branch)
      on conflict (code) do nothing;
    if found then return env_id; end if;
  end loop;
  raise exception 'environment code allocation exhausted' using errcode='23505';
end $$;

create or replace function amux.app_copy_worker_source(p_app uuid)
returns jsonb language sql stable security definer set search_path=pg_catalog as $$
  select jsonb_build_object('appId', a.id, 'orgId', a.org_id, 'slug', a.slug,
    'databaseExpected', a.copy_infra_pinned or coalesce(amux.app_copy_needs_database(a.deployed_type),false),
    'functionNamingMode',a.function_naming_mode,'environmentId',m.initial_environment_id,
    'infraProfile', a.infra_profile, 'gitRemoteUrl', f.remote_url, 'gitAuthKind', f.auth_kind)
  from amux.apps a join amux.app_forge_repos f on f.app_id = a.id
  left join amux.app_environment_migrations m on m.app_id=a.id and m.phase='active'
  where a.id = p_app;
$$;
