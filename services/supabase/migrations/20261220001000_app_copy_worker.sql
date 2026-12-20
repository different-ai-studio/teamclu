alter table amux.apps
  add column copy_infra_pinned boolean not null default false,
  add column copy_deployment_pending boolean not null default false;

create function amux.guard_app_copy_flags() returns trigger
language plpgsql set search_path = '' as $$
begin
  if current_user in ('anon', 'authenticated') then
    if tg_op = 'INSERT' and (new.copy_infra_pinned or new.copy_deployment_pending) then
      raise exception using errcode = '42501', message = 'app_copy_flags_platform_only';
    end if;
    if tg_op = 'UPDATE' and (
      new.copy_infra_pinned is distinct from old.copy_infra_pinned
      or new.copy_deployment_pending is distinct from old.copy_deployment_pending
    ) then
      raise exception using errcode = '42501', message = 'app_copy_flags_platform_only';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function amux.guard_app_copy_flags() from public, anon, authenticated;
create trigger guard_app_copy_flags
before insert or update of copy_infra_pinned, copy_deployment_pending on amux.apps
for each row execute function amux.guard_app_copy_flags();

revoke execute on function amux.app_copy_checkpoint(uuid,uuid,text,jsonb), amux.app_copy_publish(uuid,uuid)
from service_role;

create table amux.app_copy_snapshots (
  job_id uuid primary key references amux.app_copy_jobs(id) on delete cascade,
  snapshot jsonb not null
);
alter table amux.app_copy_snapshots enable row level security;
revoke all on amux.app_copy_snapshots from public, anon, authenticated, service_role;

create function amux.app_copy_worker_source(p_app uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('appId', a.id, 'orgId', a.org_id, 'slug', a.slug,
    'infraProfile', a.infra_profile, 'gitRemoteUrl', f.remote_url, 'gitAuthKind', f.auth_kind)
  from amux.apps a join amux.app_forge_repos f on f.app_id = a.id where a.id = p_app;
$$;

create function amux.app_copy_worker_checkpoint(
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

create function amux.app_copy_worker_snapshot(p_id uuid, p_token uuid)
returns jsonb language sql security definer set search_path = '' as $$
  select s.snapshot from amux.app_copy_snapshots s join amux.app_copy_jobs j on j.id = s.job_id
  where j.id = p_id and j.status = 'running'
    and j.lease_token = p_token and j.lease_until > clock_timestamp();
$$;

create function amux.app_copy_worker_publish(p_id uuid, p_token uuid)
returns amux.app_copy_jobs language plpgsql security definer set search_path = '' as $$
declare job amux.app_copy_jobs%rowtype;
declare profile text;
begin
  -- Same lock order as app_copy_publish: job, then source app.
  select * into job from amux.app_copy_jobs where id = p_id for update;
  if not found or job.lease_token is distinct from p_token or job.lease_until <= clock_timestamp()
    or job.status <> 'running' or job.stage <> 'verified' then
    raise exception using errcode = '55000', message = 'app_copy_lease_lost';
  end if;
  select a.infra_profile into profile from amux.apps a where a.id = job.source_app_id for share;
  if not found or not (job.resources ? 'sourceInfraProfile')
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

create function amux.app_copy_release_snapshot()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.status in ('succeeded','failed') and new.status <> old.status then
    delete from amux.app_copy_snapshots where job_id = new.id;
  end if;
  return null;
end;
$$;
create trigger app_copy_release_snapshot after update of status on amux.app_copy_jobs
for each row execute function amux.app_copy_release_snapshot();

revoke all on function
  amux.app_copy_worker_source(uuid), amux.app_copy_worker_checkpoint(uuid,uuid,text,jsonb,jsonb),
  amux.app_copy_worker_snapshot(uuid,uuid), amux.app_copy_worker_publish(uuid,uuid),
  amux.app_copy_release_snapshot()
from public, anon, authenticated, service_role;
grant execute on function
  amux.app_copy_worker_source(uuid), amux.app_copy_worker_checkpoint(uuid,uuid,text,jsonb,jsonb),
  amux.app_copy_worker_snapshot(uuid,uuid), amux.app_copy_worker_publish(uuid,uuid)
to service_role;
