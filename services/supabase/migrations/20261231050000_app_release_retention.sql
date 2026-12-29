-- A deployment hold survives B1 environment purge. NULL is indefinite.
-- Only a future trusted retention policy may set an expiry. Approval and
-- rollback holds must be explicitly released by their respective owners.
create table amux.app_release_references (
  release_id uuid not null references amux.app_releases(id) on delete cascade,
  kind text not null check (kind in ('deployment','approval','rollback')),
  reference_id uuid not null,
  retain_until timestamptz,
  primary key(release_id,kind,reference_id),
  check (kind='deployment' or retain_until is null)
);
-- Tombstones intentionally outlive application deletion. No provider deletes.
create table amux.app_release_reclaim_claims (
  release_id uuid primary key,
  app_id uuid not null,
  locator text not null unique,
  version_id text not null,
  artifact_digest text not null,
  claimed_at timestamptz not null default clock_timestamp()
);
alter table amux.app_release_references enable row level security;
alter table amux.app_release_reclaim_claims enable row level security;
revoke all on amux.app_release_references,amux.app_release_reclaim_claims from public,anon,authenticated,service_role;
-- Legacy imports may include bucketless keys. When the same key appears with
-- ambiguous bucket evidence, reserve all aliases conservatively.
create function amux.release_object_key(location text) returns text
language sql immutable strict set search_path=pg_catalog as $$
  select regexp_replace(location,'^oss://[^/]+/','')
$$;
revoke all on function amux.release_object_key(text) from public,anon,authenticated,service_role;
create index release_object_locator on amux.app_releases using hash (amux.release_object_key(manifest#>>'{artifact,locator}'));
create unique index claimed_release_object_key on amux.app_release_reclaim_claims (amux.release_object_key(locator));
create index environment_deployment_page on amux.app_environment_deployments(environment_id,created_at desc,id desc);

-- The app lock serializes B1 operations. Serialize across apps and different
-- manifests too, including INSERT ... ON CONFLICT on the T9 reseal path.
-- A stale transaction snapshot cannot safely recheck a waited-on tombstone.
create function amux.lock_release_object(p_locator text) returns boolean
language plpgsql set search_path=pg_catalog as $$
begin
  if current_setting('transaction_isolation') <> 'read committed' or p_locator is null then return false; end if;
  perform pg_advisory_xact_lock(hashtextextended(amux.release_object_key(p_locator),5219));
  return not exists(select from amux.app_release_reclaim_claims where amux.release_object_key(locator)=amux.release_object_key(p_locator));
end $$;

-- Recovery records survive deployment purge. A recovered object is never
-- eligible for the original-only cleanup policy. No direct service writes.
create table amux.app_release_archive_recoveries (
  release_id uuid not null references amux.app_releases(id) on delete cascade,
  environment_id uuid not null,
  attempt_id uuid not null,
  actor_id uuid not null,
  artifact jsonb not null,
  recorded_at timestamptz not null default clock_timestamp()
);
alter table amux.app_release_archive_recoveries enable row level security;
revoke all on amux.app_release_archive_recoveries from public,anon,authenticated,service_role;
create trigger immutable_recovery before update on amux.app_release_archive_recoveries
  for each row execute function amux.guard_release_evidence();
create unique index recovered_release_object_key on amux.app_release_archive_recoveries
  (amux.release_object_key(artifact->>'locator'));
create index recovered_release on amux.app_release_archive_recoveries(release_id);

create function amux.release_archive_binding(p_user uuid,p_app uuid,p_environment uuid,p_fence jsonb,p_recovery jsonb default null)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  o amux.app_environment_operations; d amux.app_environment_deployments;
  original jsonb; location text:=p_recovery->>'locator'; object_key text:=amux.release_object_key(location);
begin
  perform amux.environment_operation(p_user,p_app,p_environment,'assert',p_fence);
  select * into strict o from amux.app_environment_operations where id=(p_fence->>'operationId')::uuid;
  select * into d from amux.app_environment_deployments where environment_id=p_environment and id=o.attempt_id
    and generation=o.generation and actor_id=o.actor_id and status='running' for update;
  if not found or o.state not in ('awaiting_build','building','deploying') or not (o.snapshot ? 'sourcePin') then
    raise exception 'release_conflict' using errcode='PT409';
  end if;
  if d.release_id is not null then
    select manifest->'artifact' into original from amux.app_releases where id=d.release_id and app_id=p_app
      and manifest->'source'=o.snapshot->'sourcePin' and manifest#>>'{artifact,digest}'=d.artifact_digest;
    if not found then raise exception 'release_conflict' using errcode='PT409'; end if;
    if original->>'kind'='container' then
      original:=null;
    elsif not amux.valid_release_zip(original,p_app) or not amux.lock_release_object(original->>'locator') then
      raise exception 'release_unavailable' using errcode='PT409';
    end if;
  end if;
  if p_recovery is not null then
    if original is null or not amux.valid_release_zip(p_recovery,p_app) then
      raise exception 'release_recovery_conflict' using errcode='PT409';
    end if;
    if split_part(location,'/',3)<>split_part(original->>'locator','/',3)
      or split_part(location,'/',6)<>d.id::text
      or split_part(original->>'locator','/',6)<>d.id::text
      or location=original->>'locator' or p_recovery->>'versionId'=original->>'versionId'
      or p_recovery-array['locator','versionId']<>original-array['locator','versionId'] then
      raise exception 'release_recovery_conflict' using errcode='PT409';
    end if;
    if not amux.lock_release_object(location) then raise exception 'release_unavailable' using errcode='PT409'; end if;
    if exists(select from amux.app_releases where amux.release_object_key(manifest#>>'{artifact,locator}')=object_key) then
      raise exception 'release_recovery_conflict' using errcode='PT409';
    end if;
    insert into amux.app_release_archive_recoveries(release_id,environment_id,attempt_id,actor_id,artifact)
      values(d.release_id,p_environment,d.id,d.actor_id,p_recovery) on conflict do nothing;
    if not found and not exists(select from amux.app_release_archive_recoveries
        where release_id=d.release_id and environment_id=p_environment and attempt_id=d.id
          and actor_id=d.actor_id and artifact=p_recovery) then
      raise exception 'release_recovery_conflict' using errcode='PT409';
    end if;
  end if;
  return jsonb_build_object('artifact',original);
end $$;
revoke all on function amux.release_archive_binding(uuid,uuid,uuid,jsonb,jsonb) from public,anon,authenticated;
grant execute on function amux.release_archive_binding(uuid,uuid,uuid,jsonb,jsonb) to service_role;

create function amux.guard_release_retention() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare location text; rid uuid;
begin
  if tg_table_name='app_releases' then
    location:=new.manifest#>>'{artifact,locator}';
  else
    if tg_table_name='app_environments' then
      select release_id into rid from amux.app_environment_deployments where id=new.current_deployment_id;
    else
      rid:=new.release_id;
    end if;
    if rid is null then return new; end if;
    select manifest#>>'{artifact,locator}' into location from amux.app_releases where id=rid;
  end if;
  if not amux.lock_release_object(location) then
    raise exception 'release_unavailable' using errcode='PT409';
  end if;
  if exists(select from amux.app_release_archive_recoveries
      where amux.release_object_key(artifact->>'locator')=amux.release_object_key(location)) then
    raise exception 'release_unavailable' using errcode='PT409';
  end if;
  return new;
end $$;
create trigger guard_release_insert before insert on amux.app_releases
 for each row execute function amux.guard_release_retention();
create trigger guard_release_hold before insert or update on amux.app_release_references
 for each row execute function amux.guard_release_retention();
create trigger guard_release_serving before update of current_deployment_id on amux.app_environments
 for each row when (new.current_deployment_id is not null) execute function amux.guard_release_retention();
create trigger guard_release_recovery before update of recoverable,status on amux.app_environment_deployments
 for each row when (new.recoverable or new.status in ('running','pending')) execute function amux.guard_release_retention();

create function amux.track_release_deployment() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if new.release_id is not null and (tg_op='INSERT' or old.release_id is null) then
    insert into amux.app_release_references(release_id,kind,reference_id) values(new.release_id,'deployment',new.id);
  end if;
  return new;
end $$;
create trigger track_release_deployment after insert or update on amux.app_environment_deployments
 for each row execute function amux.track_release_deployment();
insert into amux.app_release_references(release_id,kind,reference_id)
 select release_id,'deployment',id from amux.app_environment_deployments where release_id is not null;

create function amux.claim_release_reclaim(p_app uuid,p_release uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
declare r amux.app_releases; location text; digest text;
begin
  perform from amux.apps where id=p_app and recycle_batch_id is null for update;
  if not found then return false; end if;
  -- Keep the release stable without blocking a new hold's FK key-share
  -- check while its transaction owns the object lock.
  select * into r from amux.app_releases where id=p_release and app_id=p_app for no key update;
  if not found then return false; end if;
  location:=r.manifest#>>'{artifact,locator}';
  digest:=r.manifest#>>'{artifact,digest}';
  -- T10 seals a unique immutable key per source object version. Bare keys,
  -- legacy archives and container registry sharing have no deletion policy.
  if not coalesce(amux.valid_release_zip(r.manifest->'artifact',p_app) and r.manifest#>>'{source,appId}'=p_app::text
      and r.manifest_digest='sha256:'||encode(sha256(convert_to(r.manifest::text,'UTF8')),'hex'),false)
    then return false; end if;
  if not amux.lock_release_object(location) then return false; end if;
  if exists(select from amux.app_releases where amux.release_object_key(manifest#>>'{artifact,locator}')=amux.release_object_key(location) and id<>p_release)
    or exists(select from amux.app_release_archive_recoveries where release_id=p_release
      or amux.release_object_key(artifact->>'locator')=amux.release_object_key(location))
    or exists(select from amux.app_environment_operations where app_id=p_app and finished_at is null)
    or not exists(select from amux.app_release_references where release_id=p_release and kind='deployment'
      and reference_id::text=split_part(location,'/',6))
    or exists(select from amux.app_release_references where release_id=p_release
      and (retain_until is null or retain_until>statement_timestamp()))
    or exists(select from amux.app_environment_deployments d
      join amux.app_environments e on e.id=d.environment_id
      left join amux.app_release_references h on h.release_id=d.release_id and h.kind='deployment' and h.reference_id=d.id
      where d.release_id=p_release and (h.reference_id is null or e.app_id<>p_app or e.lifecycle<>'active' or e.frozen
        or e.recycle_batch_id is not null or e.current_deployment_id=d.id or d.recoverable
        or d.status not in ('succeeded','failed','cancelled') or d.finished_at is null
        or d.artifact_digest is distinct from digest))
    then return false; end if;
  insert into amux.app_release_reclaim_claims(release_id,app_id,locator,artifact_digest,version_id)
    values(p_release,p_app,location,digest,r.manifest#>>'{artifact,versionId}') on conflict do nothing;
  return found;
end $$;

create function amux.environment_deployment_history(p_user uuid,p_app uuid,p_environment uuid,p_limit int,p_cursor uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare visible jsonb; target jsonb; anchor timestamptz; serving uuid;
begin
  visible:=amux.manage_app_environment(p_user,p_app,'list','{}');
  select x into target from jsonb_array_elements(visible->'items') x where x->>'appEnvironmentId'=p_environment::text;
  if not found
    then raise exception 'not_found' using errcode='PT404'; end if;
  select current_deployment_id into serving from amux.app_environments where id=p_environment;
  if p_limit is null or p_limit not between 1 and 100 then raise exception 'invalid_limit' using errcode='PT400'; end if;
  if p_cursor is not null then
    select created_at into anchor from amux.app_environment_deployments where environment_id=p_environment and id=p_cursor;
    if not found then raise exception 'invalid_cursor' using errcode='PT400'; end if;
  end if;
  return (with page as (
    select d.*,row_number() over(order by d.created_at desc,d.id desc) n
    from amux.app_environment_deployments d where d.environment_id=p_environment
      and (p_cursor is null or (d.created_at,d.id)<(anchor,p_cursor))
    order by d.created_at desc,d.id desc limit p_limit+1
  ), attempts as (
    -- Include the current row even when newer failed attempts fill the page.
    select * from page
    union all
    select d.*,null::bigint from amux.app_environment_deployments d
    where d.id=serving and d.environment_id=p_environment
  ), summaries as (
    select d.id,d.n,jsonb_build_object(
      'appEnvironmentId',p_environment,'attemptId',d.id,'generation',d.generation::text,
      'releaseId',r.id,'manifestDigest',case when r.manifest_digest ~ '^sha256:[0-9a-f]{64}$' then r.manifest_digest end,
      'branch',case when r.manifest#>>'{source,appEnvironmentId}'=p_environment::text then r.manifest#>>'{source,branch}' end,
      'gitCommitSha',case when d.git_sha ~ '^[0-9a-f]{40}([0-9a-f]{24})?$' then d.git_sha end,
      'artifactDigest',case when d.artifact_digest ~ '^sha256:[0-9a-f]{64}$' then d.artifact_digest end,
      'status',d.status,'serving',d.id is not distinct from serving,'createdAt',d.created_at,'finishedAt',d.finished_at
    ) item from attempts d left join amux.app_releases r on r.id=d.release_id and r.app_id=p_app
  ) select jsonb_build_object(
    'name',target->>'name','branch',target->>'branch','bindingRevision',target->>'bindingRevision',
    'servingAttempt',(select item from summaries where n is null),
    'items',coalesce(jsonb_agg(item order by n) filter(where n<=p_limit),'[]'),
    'nextCursor',case when count(n)>p_limit then max(id::text) filter(where n=p_limit) end
  ) from summaries);
end $$;

revoke all on function amux.guard_release_retention(),amux.track_release_deployment(),amux.lock_release_object(text),
  amux.environment_deployment_history(uuid,uuid,uuid,int,uuid),amux.claim_release_reclaim(uuid,uuid)
  from public,anon,authenticated,service_role;
grant execute on function amux.environment_deployment_history(uuid,uuid,uuid,int,uuid),
  amux.claim_release_reclaim(uuid,uuid) to service_role;
