create or replace function amux.app_copy_worker_source(p_app uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('appId', a.id, 'orgId', a.org_id, 'slug', a.slug,
    'databaseExpected', a.copy_infra_pinned or coalesce(amux.app_copy_needs_database(a.deployed_type),false),
    'infraProfile', a.infra_profile, 'gitRemoteUrl', f.remote_url, 'gitAuthKind', f.auth_kind)
  from amux.apps a join amux.app_forge_repos f on f.app_id = a.id where a.id = p_app;
$$;

create or replace function amux.app_copy_enqueue(p_user uuid, p_app uuid, p_team uuid, p_key text, p_name text, p_slug text)
returns amux.app_copy_jobs language plpgsql security definer set search_path = '' as $$
declare placement record;
declare job amux.app_copy_jobs%rowtype;
declare app_type text;
declare deployed_app_type text;
begin
  if not amux.app_copy_can_source(p_user, p_app) then
    raise exception using errcode = 'P0002', message = 'app_copy_source_not_found';
  end if;
  select * into placement from amux.app_copy_placement(p_user, p_app, p_team);
  if not found then
    raise exception using errcode = '42501', message = 'app_copy_not_authorized';
  end if;
  select * into job from amux.app_copy_jobs j where j.user_id = p_user and j.idempotency_key = p_key;
  if not found then
    select a.type, a.deployed_type into app_type, deployed_app_type from amux.apps a
      join amux.app_forge_repos f on f.app_id = a.id
      where a.id = p_app and f.auth_kind = 'gitea_deploy_key';
    if not found then
      raise exception using errcode = '22023', message = 'app_copy_unmanaged_source';
    end if;
    perform amux.app_copy_assert_source_type(app_type, deployed_app_type);
    insert into amux.app_copy_jobs (user_id, source_app_id, source_type, target_team_id,
      target_org_id, target_actor_id, name, target_slug, idempotency_key)
    values (p_user, p_app, app_type, p_team, placement.org_id, placement.actor_id, p_name, p_slug, p_key)
    on conflict (user_id, idempotency_key) do nothing returning * into job;
    -- Check only a fresh reservation. Raising rolls it back. A concurrent
    -- loser of the idempotency race must always see the winning job.
    if found then
      if exists (select 1 from amux.apps a
          where (a.team_id = p_team or a.org_id = placement.org_id) and a.slug = p_slug) then
        raise exception using errcode = '23505', message = 'app_copy_name_conflict';
      end if;
    else
      select * into strict job from amux.app_copy_jobs j where j.user_id = p_user and j.idempotency_key = p_key;
    end if;
  end if;
  if (job.source_app_id, job.target_team_id, job.name) is distinct from (p_app, p_team, p_name) then
    raise exception using errcode = '23505', message = 'app_copy_idempotency_conflict';
  end if;
  return job;
end;
$$;

create or replace function amux.app_copy_worker_checkpoint(
  p_id uuid, p_token uuid, p_stage text, p_resources jsonb, p_snapshot jsonb
) returns amux.app_copy_jobs language plpgsql security definer set search_path = '' as $$
declare job amux.app_copy_jobs%rowtype;
declare resource_key text;
begin
  select * into job from amux.app_copy_jobs
    where id = p_id and lease_token = p_token and lease_until > clock_timestamp()
      and status = 'running' for update;
  if not found then
    raise exception using errcode = '55000', message = 'app_copy_lease_lost';
  end if;
  -- Only snapshot validation may attach the names. The stage transition
  -- and artifact write are atomic, and later checkpoints cannot replace them.
  if p_resources ? 'pendingMigrationNames' then
    if p_stage <> 'snapshot_validated' or not amux.app_copy_needs_database(job.source_type)
      or jsonb_typeof(p_resources->'pendingMigrationNames') is distinct from 'array' then
      raise exception using errcode = '22023', message = 'app_copy_invalid_checkpoint';
    end if;
    if jsonb_array_length(p_resources->'pendingMigrationNames') > 500 or exists (
      select 1 from jsonb_array_elements_text(p_resources->'pendingMigrationNames') as names(filename)
      where filename is null or filename collate "C" !~ '^[0-9]{1,16}_[A-Za-z0-9][A-Za-z0-9_.-]{0,100}[.]sql$'
    ) then
      raise exception using errcode = '22023', message = 'app_copy_invalid_checkpoint';
    end if;
  elsif p_stage = 'snapshot_validated' and amux.app_copy_needs_database(job.source_type) then
    raise exception using errcode = '22023', message = 'app_copy_invalid_checkpoint';
  end if;
  foreach resource_key in array array['sourceInfraProfile', 'sourceGitOwner', 'targetInfraProfile', 'targetGitOwner'] loop
    if job.resources ? resource_key and p_resources ? resource_key
      and job.resources->resource_key is distinct from p_resources->resource_key then
      raise exception using errcode = '22023', message = 'app_copy_invalid_checkpoint';
    end if;
  end loop;
  if p_stage = 'snapshot_pinned' and
    (not (p_resources ?& array['sourceInfraProfile', 'targetInfraProfile'])
    or coalesce(p_resources->>'sourceGitOwner','') = '' or coalesce(p_resources->>'targetGitOwner','') = '') then
    raise exception using errcode = '22023', message = 'app_copy_invalid_checkpoint';
  end if;
  if (p_snapshot is not null or p_resources ?| array['snapshotRef','snapshotChecksum']) and (
    p_stage <> 'snapshot_validated' or p_snapshot is null
    or p_resources->>'snapshotRef' is distinct from p_id::text
    or jsonb_typeof(p_snapshot) is distinct from 'object'
    or octet_length(p_snapshot::text) > 4000000
  ) then
    raise exception using errcode = '22023', message = 'app_copy_snapshot_invalid';
  end if;
  if p_stage = 'snapshot_validated' and (p_resources->>'treeId' ~ '^[0-9a-f]{40}$') is not true then
    raise exception using errcode = '22023', message = 'app_copy_invalid_checkpoint';
  end if;
  perform amux.app_copy_checkpoint(p_id, p_token, p_stage, p_resources);
  if p_snapshot is not null then
    insert into amux.app_copy_snapshots (job_id,snapshot) values (p_id,p_snapshot);
  end if;
  -- Retry allowance is per stage, not per heartbeat or per task.
  update amux.app_copy_jobs set attempts = 0 where id = p_id returning * into job;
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
  select a.infra_profile, a.copy_infra_pinned or coalesce(amux.app_copy_needs_database(a.deployed_type),false)
    into profile, database_expected from amux.apps a where a.id = job.source_app_id for share;
  if not found or not (job.resources ? 'sourceInfraProfile')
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

-- Check current direct access to the target, independent of source membership.
-- No job identifiers, source metadata or schema payload cross this boundary.
create function amux.app_copy_pending_migration_names(p_app uuid, p_user uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not amux.app_copy_can_source(p_user, p_app) then return null; end if;
  return (select j.resources->'pendingMigrationNames'
    from amux.app_copy_jobs j join amux.apps a on a.id = j.target_app_id
    where a.id = p_app and a.copy_deployment_pending and j.status = 'succeeded');
end;
$$;
revoke all on function amux.app_copy_pending_migration_names(uuid, uuid) from public, anon, authenticated;
grant execute on function amux.app_copy_pending_migration_names(uuid, uuid) to service_role;
