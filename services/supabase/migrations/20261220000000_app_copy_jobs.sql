-- Copy tasks reserve identifiers before external writes. Only publication
-- creates rows visible to the normal app, workspace, and forge interfaces.
create table amux.app_copy_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  source_app_id uuid not null,
  source_type text not null,
  target_team_id uuid not null,
  target_org_id uuid not null,
  target_actor_id uuid not null,
  target_app_id uuid not null unique default gen_random_uuid(),
  target_workspace_id uuid not null unique default gen_random_uuid(),
  target_slug text not null,
  name text not null,
  idempotency_key text not null,
  status text not null default 'queued' check (status in ('queued', 'running', 'cleanup_pending', 'failed', 'succeeded')),
  stage text not null default 'queued' check (stage in ('queued', 'snapshot_pinned', 'snapshot_validated', 'git_ready', 'schema_ready', 'verified', 'cleanup', 'complete')),
  resources jsonb not null default '{}',
  attempts integer not null default 0,
  lease_token uuid,
  lease_until timestamptz,
  next_run_at timestamptz not null default now(),
  error_code text,
  created_at timestamptz not null default now(),
  unique (user_id, idempotency_key)
);

create index app_copy_jobs_ready_idx on amux.app_copy_jobs (next_run_at, id)
  where status in ('queued', 'running', 'cleanup_pending');

alter table amux.app_copy_jobs enable row level security;
revoke all on amux.app_copy_jobs from public, anon, authenticated, service_role;
grant select on amux.app_copy_jobs to service_role;
-- IDs are retained even if the source app or membership is removed, so a
-- revoked job can still identify and clean up its own target resources.

create function amux.app_copy_can_source(p_user uuid, p_app uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare source amux.apps%rowtype;
begin
  select a.* into source from amux.apps a where a.id = p_app for share;
  if not found then return false; end if;
  -- Any current human organization membership confers visibility of a
  -- direct grant. Agent delegation and organization grants do not count.
  perform 1 from amux.actors actor
    join amux.members m on m.id = actor.id
    join amux.teams team on team.id = actor.team_id
    where actor.user_id = p_user and actor.actor_type = 'member'
      and m.status = 'active' and team.oid = source.org_id
    limit 1 for share of actor, m, team;
  if not found then return false; end if;
  if source.created_by_user_id = p_user then return true; end if;
  perform 1 from amux.app_grants g
    where g.app_id = p_app and g.principal_user_id = p_user and g.level = 'admin'
    for share;
  return found;
end;
$$;

create function amux.app_copy_placement(p_user uuid, p_app uuid, p_team uuid)
returns table (actor_id uuid, org_id uuid)
language plpgsql security definer set search_path = '' as $$
declare source_team uuid;
begin
  if not amux.app_copy_can_source(p_user, p_app) then return; end if;
  select l.team_id into source_team from amux.app_links l where l.app_id = p_app for share;
  if source_team is null or source_team = p_team then return; end if;
  return query select actor.id, team.oid
    from amux.actors actor
    join amux.members m on m.id = actor.id
    join amux.teams team on team.id = actor.team_id
    where actor.user_id = p_user and actor.actor_type = 'member'
      and m.status = 'active' and team.id = p_team and team.oid is not null
    for share of actor, m, team;
end;
$$;

create function amux.app_copy_authorized(p_user uuid, p_app uuid, p_team uuid)
returns boolean language sql security definer set search_path = '' as $$
  select exists (select 1 from amux.app_copy_placement(p_user, p_app, p_team));
$$;

create function amux.app_copy_targets(p_user uuid, p_app uuid, p_after uuid, p_limit integer)
returns table (id uuid, name text)
language plpgsql security definer set search_path = '' as $$
begin
  if not amux.app_copy_can_source(p_user, p_app) then
    raise exception using errcode = 'P0002', message = 'app_copy_source_not_found';
  end if;
  return query select t.id, t.name from amux.teams t
    join amux.actors a on a.team_id = t.id and a.user_id = p_user and a.actor_type = 'member'
    join amux.members m on m.id = a.id and m.status = 'active'
    join amux.app_links l on l.app_id = p_app and l.team_id <> t.id
    where t.oid is not null and (p_after is null or t.id > p_after)
    order by t.id limit least(101, greatest(1, p_limit));
end;
$$;

-- Keep the non-database type set aligned with validation/app-type.ts.
create function amux.app_copy_needs_database(p_type text)
returns boolean language sql immutable set search_path = '' as $$
  select btrim(p_type) not in ('static_web', 'slides', 'imported');
$$;

create function amux.app_copy_assert_source_type(p_type text, p_deployed_type text)
returns void language plpgsql immutable set search_path = '' as $$
begin
  if p_deployed_type is not null and
    amux.app_copy_needs_database(p_type) <> amux.app_copy_needs_database(p_deployed_type) then
    raise exception using errcode = '22023', message = 'app_copy_pending_database_mode';
  end if;
end;
$$;

create function amux.app_copy_assert_resources(p_stage text, p_resources jsonb, p_source_type text)
returns void language plpgsql immutable set search_path = '' as $$
begin
  if (p_resources->>'sourceCommitSha' ~ '^[0-9a-f]{40}$') is not true
    or (p_resources->>'sourceOrgId' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') is not true
    or coalesce(btrim(p_resources->>'sourceSlug'), '') = '' then
    raise exception using errcode = '22023', message = 'app_copy_invalid_checkpoint';
  end if;
  if p_resources ?| array['snapshotRef', 'snapshotChecksum'] then
    if jsonb_typeof(p_resources->'snapshotRef') is distinct from 'string'
      or coalesce(btrim(p_resources->>'snapshotRef'), '') = ''
      or (p_resources->>'snapshotChecksum' ~ '^[0-9a-f]{64}$') is not true then
      raise exception using errcode = '22023', message = 'app_copy_invalid_checkpoint';
    end if;
  end if;
  if p_stage in ('git_ready', 'schema_ready', 'verified') and (
    (p_resources->>'targetCommitSha' ~ '^[0-9a-f]{40}$') is not true
    or (p_resources->>'treeId' ~ '^[0-9a-f]{40}$') is not true
    or jsonb_typeof(p_resources->'remoteUrl') is distinct from 'string'
    or coalesce(btrim(p_resources->>'remoteUrl'), '') = ''
  ) then
    raise exception using errcode = '22023', message = 'app_copy_invalid_checkpoint';
  end if;
  if p_stage in ('schema_ready', 'verified') then
    if amux.app_copy_needs_database(p_source_type) then
      if jsonb_typeof(p_resources->'schemaProvisioned') is distinct from 'boolean'
        or (p_resources->'schemaProvisioned' = 'true'::jsonb) <> (p_resources ? 'snapshotRef') then
        raise exception using errcode = '22023', message = 'app_copy_schema_disposition_required';
      end if;
    elsif p_resources ? 'snapshotRef'
      or (p_resources ? 'schemaProvisioned' and p_resources->'schemaProvisioned' is distinct from 'false'::jsonb) then
      raise exception using errcode = '22023', message = 'app_copy_schema_disposition_required';
    end if;
  end if;
end;
$$;

create function amux.app_copy_enqueue(p_user uuid, p_app uuid, p_team uuid, p_key text, p_name text, p_slug text)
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
    if not found then
      select * into strict job from amux.app_copy_jobs j where j.user_id = p_user and j.idempotency_key = p_key;
    end if;
  end if;
  if (job.source_app_id, job.target_team_id, job.name) is distinct from (p_app, p_team, p_name) then
    raise exception using errcode = '23505', message = 'app_copy_idempotency_conflict';
  end if;
  return job;
end;
$$;

create function amux.app_copy_claim(p_until timestamptz)
returns amux.app_copy_jobs language sql security definer set search_path = '' as $$
  update amux.app_copy_jobs j set
    status = case when j.status = 'cleanup_pending' then j.status else 'running' end,
    lease_token = gen_random_uuid(), lease_until = least(p_until, clock_timestamp() + interval '5 minutes'),
    attempts = j.attempts + 1
  where j.id = (
    select q.id from amux.app_copy_jobs q
      where q.status in ('queued', 'running', 'cleanup_pending') and q.next_run_at <= clock_timestamp()
        and (q.lease_until is null or q.lease_until <= clock_timestamp()) and p_until > clock_timestamp()
      order by q.next_run_at, q.id limit 1 for update skip locked
  ) returning j.*;
$$;

create function amux.app_copy_checkpoint(p_id uuid, p_token uuid, p_stage text, p_resources jsonb)
returns amux.app_copy_jobs language plpgsql security definer set search_path = '' as $$
declare job amux.app_copy_jobs%rowtype;
declare merged_resources jsonb;
declare resource_key text;
begin
  select * into job from amux.app_copy_jobs
    where id = p_id and lease_token = p_token and lease_until > clock_timestamp() and status = 'running'
      and (stage, p_stage) in (('queued', 'snapshot_pinned'), ('snapshot_pinned', 'snapshot_validated'),
        ('snapshot_validated', 'git_ready'), ('git_ready', 'schema_ready'), ('schema_ready', 'verified'))
    for update;
  if not found or job.lease_until <= clock_timestamp() then
    raise exception using errcode = '55000', message = 'app_copy_lease_lost';
  end if;
  if jsonb_typeof(p_resources) is distinct from 'object' then
    raise exception using errcode = '22023', message = 'app_copy_invalid_checkpoint';
  end if;
  foreach resource_key in array array['sourceCommitSha', 'sourceOrgId', 'sourceSlug', 'snapshotRef',
    'snapshotChecksum', 'remoteUrl', 'targetCommitSha', 'treeId', 'schemaProvisioned'] loop
    if p_resources ? resource_key and job.resources ? resource_key
      and p_resources->resource_key is distinct from job.resources->resource_key then
      raise exception using errcode = '22023', message = 'app_copy_immutable_resources';
    end if;
  end loop;
  merged_resources := job.resources || p_resources;
  perform amux.app_copy_assert_resources(p_stage, merged_resources, job.source_type);
  update amux.app_copy_jobs set stage = p_stage, resources = merged_resources
    where id = p_id returning * into job;
  return job;
end;
$$;

create function amux.app_copy_transition(p_id uuid, p_token uuid, p_action text, p_error text, p_next_run timestamptz)
returns amux.app_copy_jobs language plpgsql security definer set search_path = '' as $$
declare job amux.app_copy_jobs%rowtype;
begin
  update amux.app_copy_jobs set
    status = case p_action when 'cleaned' then 'failed' when 'fail' then 'cleanup_pending' else status end,
    stage = case when p_action = 'fail' then 'cleanup' else stage end,
    error_code = coalesce(p_error, error_code),
    lease_token = null, lease_until = null, next_run_at = coalesce(p_next_run, clock_timestamp())
    where id = p_id and lease_token = p_token and lease_until > clock_timestamp() and
      ((status = 'running' and p_action in ('fail', 'retry'))
        or (status = 'cleanup_pending' and p_action in ('retry', 'cleaned')))
    returning * into job;
  if not found then
    raise exception using errcode = '55000', message = 'app_copy_lease_lost';
  end if;
  return job;
end;
$$;

create function amux.app_copy_publish(p_id uuid, p_token uuid)
returns amux.app_copy_jobs language plpgsql security definer set search_path = '' as $$
declare job amux.app_copy_jobs%rowtype;
declare placement record;
declare source amux.apps%rowtype;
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
  select * into strict source from amux.apps a where a.id = job.source_app_id;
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
    values (job.target_app_id, job.target_team_id, job.target_org_id, job.target_actor_id, job.user_id,
      job.target_workspace_id, job.name, job.target_slug, job.source_type, 'personal', 'app_code',
      'ready', job.resources->>'remoteUrl', 'gitea_deploy_key');
  update amux.app_copy_jobs set status = 'succeeded', stage = 'complete', lease_token = null,
    lease_until = null, error_code = null where id = p_id returning * into job;
  return job;
end;
$$;

revoke all on function
  amux.app_copy_needs_database(text),
  amux.app_copy_assert_source_type(text, text),
  amux.app_copy_assert_resources(text, jsonb, text),
  amux.app_copy_can_source(uuid, uuid),
  amux.app_copy_placement(uuid, uuid, uuid),
  amux.app_copy_authorized(uuid, uuid, uuid),
  amux.app_copy_targets(uuid, uuid, uuid, integer),
  amux.app_copy_enqueue(uuid, uuid, uuid, text, text, text),
  amux.app_copy_claim(timestamptz),
  amux.app_copy_checkpoint(uuid, uuid, text, jsonb),
  amux.app_copy_transition(uuid, uuid, text, text, timestamptz),
  amux.app_copy_publish(uuid, uuid)
from public, anon, authenticated, service_role;

grant execute on function
  amux.app_copy_can_source(uuid, uuid),
  amux.app_copy_authorized(uuid, uuid, uuid),
  amux.app_copy_targets(uuid, uuid, uuid, integer),
  amux.app_copy_enqueue(uuid, uuid, uuid, text, text, text),
  amux.app_copy_claim(timestamptz),
  amux.app_copy_checkpoint(uuid, uuid, text, jsonb),
  amux.app_copy_transition(uuid, uuid, text, text, timestamptz),
  amux.app_copy_publish(uuid, uuid)
to service_role;
