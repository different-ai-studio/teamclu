-- Keep the pin separate from worker checkpoints. Old jobs have no pin.
-- The original selector (including omission) is request identity, distinct
-- from the resolved environment. A later B1 activation cannot change it.
alter table amux.app_copy_jobs add column source_pin jsonb, add column source_selector uuid;

-- A legacy client cannot silently export the initial environment after B1.
alter function amux.app_copy_enqueue(uuid,uuid,uuid,text,text,text) rename to app_copy_enqueue_legacy;
revoke all on function amux.app_copy_enqueue_legacy(uuid,uuid,uuid,text,text,text) from public,anon,authenticated,service_role;
create function amux.app_copy_enqueue(p_user uuid,p_app uuid,p_team uuid,p_key text,p_name text,p_slug text)
returns amux.app_copy_jobs language plpgsql security definer set search_path=pg_catalog as $$
begin
  if amux.app_copy_can_source(p_user,p_app) and exists(select from amux.apps
      where id=p_app and multi_environment_enabled_at is not null) then
    raise exception 'app_environment_required' using errcode='PT409';
  end if;
  return amux.app_copy_enqueue_legacy(p_user,p_app,p_team,p_key,p_name,p_slug);
end $$;

-- Fence pre-B1 workers too. They cannot resolve a scoped database by app alone.
alter function amux.app_copy_worker_source(uuid) rename to app_copy_legacy_source;
revoke all on function amux.app_copy_legacy_source(uuid) from public,anon,authenticated,service_role;
create function amux.app_copy_worker_source(p_app uuid)
returns jsonb language sql stable security definer set search_path=pg_catalog as $$
 select amux.app_copy_legacy_source(p_app) from amux.apps
 where id=p_app and multi_environment_enabled_at is null and recycle_batch_id is null
$$;

create function amux.copy_environment_source(p_user uuid,p_app uuid,p_environment uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare a amux.apps; e amux.app_environments; f amux.app_forge_repos; actor uuid;
  initial_id uuid; vars jsonb; multi boolean; effective_role text;
begin
  if not amux.app_copy_can_source(p_user,p_app) then
    raise exception 'app_copy_source_not_found' using errcode='PT404';
  end if;
  select * into a from amux.apps where id=p_app and recycle_batch_id is null for share;
  if not found then raise exception 'app_copy_source_not_found' using errcode='PT404'; end if;
  multi:=a.multi_environment_enabled_at is not null;
  if multi and p_environment is null then raise exception 'app_environment_required' using errcode='PT409'; end if;
  select initial_environment_id into initial_id from amux.app_environment_migrations
    where app_id=p_app and phase='active' for share;
  if initial_id is null and not multi and p_environment is null then return null; end if;
  select * into e from amux.app_environments where app_id=p_app and id=coalesce(p_environment,initial_id)
    and lifecycle='active' and (multi or id=initial_id) for share;
  if not found then raise exception 'app_copy_source_not_found' using errcode='PT404'; end if;
  if multi then
    select x.id into actor from amux.actors x join amux.members m on m.id=x.id
      where x.team_id=a.team_id and x.user_id=p_user and m.status='active' for share of x,m;
    effective_role:=amux.effective_environment_role(actor,p_app,e.id);
    if actor is null or coalesce(effective_role,'none')='none' then
      raise exception 'app_copy_source_not_found' using errcode='PT404';
    end if;
  end if;
  -- Match read_environment_snapshot's effective stop, including A1 callers
  -- without a team actor. Keep the existing shared locks (no lock upgrade).
  if e.frozen or (select frozen from amux.app_environment_cutovers where app_id=p_app
      order by generation desc limit 1 for share)
    or exists(select from amux.app_lifecycle_operations where app_id=p_app and kind='delete' and status<>'succeeded')
    or amux.environment_gateway_conflict(p_app)
    or exists(select from amux.app_api_enrollments n where n.app_id=p_app and n.app_environment_id=e.id
      and (n.state is distinct from 'ready' or not exists(select from amux.app_environment_gateways g
        where g.app_id=p_app and g.app_environment_id=e.id and g.gateway_environment_id=n.environment_id)))
    or exists(select from amux.app_environment_drains where app_id=p_app)
    or exists(select from amux.app_environment_operations where environment_id=e.id and finished_at is null) then
    raise exception 'lifecycle_conflict' using errcode='PT409';
  end if;
  -- Unbound A1 callers retain the original managed repository protocol.
  if not multi and e.branch is null and p_environment is null then return null; end if;
  if e.branch is null then raise exception 'app_copy_source_changed' using errcode='22023'; end if;
  select * into f from amux.app_forge_repos where app_id=p_app and auth_kind='gitea_deploy_key' for share;
  if not found then raise exception 'app_copy_unmanaged_source' using errcode='22023'; end if;
  select * into a from amux.runtime_app(p_app,e.id);
  if a.id is null then raise exception 'app_copy_source_changed' using errcode='22023'; end if;
  perform amux.app_copy_assert_source_type(a.type,a.deployed_type);
  -- Only explicitly non-secret ordinary variables. Never export ciphertext,
  -- runtime projections, endpoints, Cron state, or identity-bearing settings.
  select coalesce(jsonb_object_agg(key,value),'{}') into vars from (
    -- Same threshold as environment_operation('list'). The worker and
    -- publication rebuild this filtered scope before comparing the pin.
    select key,value from amux.app_environment_variables where multi and effective_role in ('write','admin')
      and environment_id=e.id and not is_secret
    union all select key,value from amux.app_env_vars where not multi and app_id=p_app and not is_secret
  ) v where key ~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$' and not starts_with(key,'TEAMCLU_')
    and key not in ('PORT','NODE_ENV','DATABASE_URL','APP_PUBLIC_URL','API_BASE','SUPABASE_URL','SUPABASE_ANON_KEY');
  return jsonb_build_object('appId',p_app,'appEnvironmentId',e.id,'branch',e.branch,
    'bindingRevision',e.binding_revision::text,'generation',e.generation::text,'variables',vars,
    'servingSha',case when a.fc_status='live' then a.git_commit_sha end,
    'orgId',a.org_id,'slug',a.slug,'sourceType',a.type,'functionNamingMode',a.function_naming_mode,
    'databaseExpected',(e.id=initial_id and a.copy_infra_pinned)
      or coalesce(amux.app_copy_needs_database(a.deployed_type),false)
      or exists(select from amux.app_environment_bindings where environment_id=e.id and purpose='schema'),
    'infraProfile',a.infra_profile,'gitRemoteUrl',f.remote_url,'gitAuthKind',f.auth_kind);
end $$;

-- A rebind must stop publication, but an authorized user still needs to
-- see why the job failed. Never expose a removed or invisible source.
create function amux.app_copy_status_authorized(p_id uuid,p_user uuid)
returns boolean language sql security definer set search_path=pg_catalog as $$
 select exists(select from amux.app_copy_jobs j join amux.apps a on a.id=j.source_app_id
   join amux.app_environments e on e.app_id=a.id and e.id=(j.source_pin->>'appEnvironmentId')::uuid
   where j.id=p_id and j.user_id=p_user and a.recycle_batch_id is null and e.lifecycle='active'
   and amux.app_copy_authorized(p_user,a.id,j.target_team_id)
   and (a.multi_environment_enabled_at is null or exists(select from amux.actors x
      where x.team_id=a.team_id and x.user_id=p_user and x.actor_type='member'
        and amux.effective_environment_role(x.id,a.id,e.id)<>'none')))
$$;
revoke all on function amux.app_copy_status_authorized(uuid,uuid) from public,anon,authenticated;
grant execute on function amux.app_copy_status_authorized(uuid,uuid) to service_role;

-- Null pin probes for an existing reservation before any provider I/O.
-- Admission repeats all authorization and compares the entire locked scope.
create function amux.app_copy_scope(p_user uuid,p_app uuid,p_team uuid,p_environment uuid,
 p_key text,p_name text,p_slug text,p_pin jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare s jsonb; j amux.app_copy_jobs; placement record;
begin
  select * into placement from amux.app_copy_placement(p_user,p_app,p_team);
  if not found then
    if not amux.app_copy_can_source(p_user,p_app) then raise exception 'app_copy_source_not_found' using errcode='PT404'; end if;
    raise exception 'app_copy_not_authorized' using errcode='42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user::text||':'||p_key,0));
  select * into j from amux.app_copy_jobs where user_id=p_user and idempotency_key=p_key;
  if found then
    if (j.source_app_id,j.target_team_id,j.name,j.source_selector) is distinct from
        (p_app,p_team,p_name,p_environment) then
      raise exception 'app_copy_idempotency_conflict' using errcode='23505';
    end if;
    -- Replay is a status read. Do not recapture the source or require it
    -- to be eligible for a new job. Placement above covers legacy jobs.
    if j.source_pin is not null and not amux.app_copy_status_authorized(j.id,p_user) then
      raise exception 'app_copy_source_not_found' using errcode='PT404';
    end if;
    return jsonb_build_object('job',j);
  end if;
  s:=amux.copy_environment_source(p_user,p_app,p_environment);
  if p_pin is null then
    if s is null then return jsonb_build_object('job',amux.app_copy_enqueue(p_user,p_app,p_team,p_key,p_name,p_slug)); end if;
    return jsonb_build_object('source',s);
  end if;
  if s is null or p_pin-array['sha','tree','schemaRef','repositoryId'] is distinct from s
    or (p_pin->>'sha' ~ '^[0-9a-f]{40}$') is not true or (p_pin->>'tree' ~ '^[0-9a-f]{40}$') is not true
    or (p_pin->>'repositoryId' ~ '^[1-9][0-9]{0,18}$') is not true
    or not (p_pin ? 'schemaRef') or (p_pin->>'schemaRef' is not null and p_pin->>'schemaRef' !~ '^[0-9a-f]{64}$')
    or ((s->>'databaseExpected')::boolean and p_pin->>'schemaRef' is null) then
    raise exception 'app_copy_source_changed' using errcode='22023';
  end if;
  if exists(select from amux.apps where (team_id=p_team or org_id=placement.org_id) and slug=p_slug) then
    raise exception 'app_copy_name_conflict' using errcode='23505';
  end if;
  insert into amux.app_copy_jobs(user_id,source_app_id,source_type,target_team_id,target_org_id,target_actor_id,
    name,target_slug,idempotency_key,source_pin,source_selector)
   values(p_user,p_app,s->>'sourceType',p_team,placement.org_id,placement.actor_id,p_name,p_slug,p_key,p_pin,p_environment)
   returning * into j;
  if j.target_environment_id is null then raise exception 'app_copy_source_changed' using errcode='22023'; end if;
  return jsonb_build_object('job',j);
end $$;

create function amux.app_copy_checked_source(p_id uuid,p_user uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare j amux.app_copy_jobs; s jsonb;
begin
  select * into j from amux.app_copy_jobs where id=p_id and user_id=p_user;
  if not found or j.source_pin is null or not amux.app_copy_authorized(p_user,j.source_app_id,j.target_team_id) then
    raise exception 'app_copy_not_authorized' using errcode='42501';
  end if;
  s:=amux.copy_environment_source(p_user,j.source_app_id,(j.source_pin->>'appEnvironmentId')::uuid);
  if j.source_pin-array['sha','tree','schemaRef','repositoryId'] is distinct from s then
    raise exception 'app_copy_source_changed' using errcode='22023';
  end if;
  return s;
end $$;

revoke all on function amux.copy_environment_source(uuid,uuid,uuid) from public,anon,authenticated,service_role;
revoke all on function amux.app_copy_enqueue(uuid,uuid,uuid,text,text,text),amux.app_copy_worker_source(uuid),
 amux.app_copy_scope(uuid,uuid,uuid,uuid,text,text,text,jsonb),amux.app_copy_checked_source(uuid,uuid) from public,anon,authenticated;
grant execute on function amux.app_copy_enqueue(uuid,uuid,uuid,text,text,text),amux.app_copy_worker_source(uuid),
 amux.app_copy_scope(uuid,uuid,uuid,uuid,text,text,text,jsonb),amux.app_copy_checked_source(uuid,uuid) to service_role;

-- Retain linked placement, worker lease and first-deploy confirmation.
create or replace function amux.app_copy_publish(p_id uuid, p_token uuid)
returns amux.app_copy_jobs language plpgsql security definer set search_path = '' as $$
declare job amux.app_copy_jobs%rowtype;
declare placement record;
declare source amux.apps%rowtype;
declare target_user_id uuid;
begin
  select * into job from amux.app_copy_jobs
    where id = p_id and lease_token = p_token and lease_until > clock_timestamp()
      and status = 'running' and stage = 'verified' for update;
  if not found then
    raise exception using errcode = '55000', message = 'app_copy_lease_lost';
  end if;
  select * into placement from amux.app_copy_placement(job.user_id, job.source_app_id, job.target_team_id);
  if not found or (placement.actor_id, placement.org_id) is distinct from (job.target_actor_id, job.target_org_id) then
    raise exception using errcode = '42501', message = 'app_copy_not_authorized';
  end if;
  -- Placement locked the selected actor. The target creator uses that actor's
  -- organization identity, while the job remains owned by the source caller.
  select a.user_id into strict target_user_id from amux.actors a where a.id = placement.actor_id;
  if job.source_pin is null then
    select * into strict source from amux.apps a where a.id = job.source_app_id;
    if source.multi_environment_enabled_at is not null then raise exception 'app_copy_source_changed' using errcode='22023'; end if;
  else
    perform amux.app_copy_checked_source(p_id,job.user_id);
    select * into strict source from amux.runtime_app(job.source_app_id,(job.source_pin->>'appEnvironmentId')::uuid);
    if (job.resources->>'sourceCommitSha',job.resources->>'treeId',job.resources->>'snapshotChecksum')
        is distinct from (job.source_pin->>'sha',job.source_pin->>'tree',job.source_pin->>'schemaRef') then
      raise exception 'app_copy_source_changed' using errcode='22023';
    end if;
  end if;
  perform amux.app_copy_assert_source_type(source.type, source.deployed_type);
  perform amux.app_copy_assert_resources('verified', job.resources, job.source_type);
  if (source.type, source.org_id::text, source.slug) is distinct from
    (job.source_type, job.resources->>'sourceOrgId', job.resources->>'sourceSlug') then
    raise exception using errcode = '22023', message = 'app_copy_source_changed';
  end if;
  if job.lease_until <= clock_timestamp() then
    raise exception using errcode = '55000', message = 'app_copy_lease_lost';
  end if;
  insert into amux.workspaces (id, team_id, created_by_member_id, name)
    values (job.target_workspace_id, job.target_team_id, job.target_actor_id, 'app-' || job.target_app_id::text);
  -- Existing triggers populate the TeamClu app link and forge projection.
  insert into amux.apps (id, team_id, org_id, created_by_actor_id, created_by_user_id, workspace_id,
    name, slug, type, visibility, function_naming_mode, provision_status, git_remote_url, git_auth_kind)
    values (job.target_app_id, job.target_team_id, job.target_org_id, job.target_actor_id, target_user_id,
      job.target_workspace_id, job.name, job.target_slug, job.source_type, 'personal', 'app_code',
      'ready', job.resources->>'remoteUrl', 'gitea_deploy_key');
  if job.source_pin is not null then
    update amux.app_environments set branch='main' where id=job.target_environment_id and app_id=job.target_app_id;
    if not found then raise exception 'app_copy_invalid_checkpoint' using errcode='22023'; end if;
    insert into amux.app_env_vars(app_id,key,value)
      select job.target_app_id,key,value from jsonb_each_text(job.source_pin->'variables');
  end if;
  update amux.app_copy_jobs set status = 'succeeded', stage = 'complete', lease_token = null,
    lease_until = null, error_code = null where id = p_id returning * into job;
  return job;
end;
$$;

create or replace function amux.app_copy_worker_publish(p_id uuid, p_token uuid)
returns amux.app_copy_jobs language plpgsql security definer set search_path = '' as $$
declare job amux.app_copy_jobs%rowtype;
declare profile text;
declare database_expected boolean;
begin
  -- Same lock order as app_copy_publish: job, then source app.
  select * into job from amux.app_copy_jobs where id = p_id for update;
  if not found or job.lease_token is distinct from p_token or job.lease_until <= clock_timestamp()
    or job.status <> 'running' or job.stage <> 'verified' then
    raise exception using errcode = '55000', message = 'app_copy_lease_lost';
  end if;
  if job.source_pin is not null then
    perform amux.app_copy_checked_source(p_id,job.user_id);
    profile:=job.source_pin->>'infraProfile';
    database_expected:=(job.source_pin->>'databaseExpected')::boolean;
  else
    select a.infra_profile, a.copy_infra_pinned or coalesce(amux.app_copy_needs_database(a.deployed_type),false)
    into profile, database_expected from amux.apps a where a.id = job.source_app_id for share;
    if not found then raise exception 'app_copy_source_changed' using errcode='22023'; end if;
  end if;
  if not (job.resources ? 'sourceInfraProfile')
    or (database_expected and job.resources->'schemaProvisioned' is distinct from 'true'::jsonb)
    or profile is distinct from job.resources->>'sourceInfraProfile' then
    raise exception using errcode = '22023', message = 'app_copy_source_changed';
  end if;
  perform 1 from amux.app_forge_repos where app_id = job.source_app_id and auth_kind = 'gitea_deploy_key' for share;
  if not found then
    raise exception using errcode = '22023', message = 'app_copy_source_changed';
  end if;
  if job.resources->'schemaProvisioned' = 'true'::jsonb
    and (not (job.resources ? 'targetInfraProfile')
      or not exists(select 1 from amux.app_copy_snapshots where job_id = p_id)) then
    raise exception using errcode = '22023', message = 'app_copy_snapshot_invalid';
  end if;
  select * into job from amux.app_copy_publish(p_id,p_token);
  update amux.apps set copy_deployment_pending = true,
    copy_infra_pinned = coalesce(job.resources->'schemaProvisioned' = 'true'::jsonb,false),
    infra_profile = case when job.resources->'schemaProvisioned' = 'true'::jsonb
      then job.resources->>'targetInfraProfile' else null end
    where id = job.target_app_id;
  return job;
end;
$$;
