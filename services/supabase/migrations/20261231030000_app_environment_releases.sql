-- Internal release evidence only. Historical attempts keep a NULL reference.
create table amux.app_releases (
  id uuid primary key default gen_random_uuid(),
  app_id uuid not null references amux.apps(id) on delete cascade,
  manifest_digest text not null,
  manifest jsonb not null,
  created_at timestamptz not null default clock_timestamp(),
  unique(app_id,manifest_digest)
);
alter table amux.app_releases enable row level security;
revoke all on amux.app_releases from public,anon,authenticated,service_role;
alter table amux.app_environment_deployments add column release_id uuid references amux.app_releases(id);
-- A1 granted table-wide writes to the service. Retain the old writable
-- columns, but require seal_release for the new link, including on INSERT.
revoke insert,update on amux.app_environment_deployments from service_role;
grant insert(id,environment_id,source_ref,git_sha,artifact_digest,version,config_ref,recoverable,actor_id,
             idempotency_key,generation,status,error_code,created_at,finished_at,verified_at,verified_id),
      update(id,environment_id,source_ref,git_sha,artifact_digest,version,config_ref,recoverable,actor_id,
             idempotency_key,generation,status,error_code,created_at,finished_at,verified_at,verified_id)
  on amux.app_environment_deployments to service_role;
create index app_environment_release_references on amux.app_environment_deployments(release_id) where release_id is not null;

-- A1 receipts hash all deployment fields. An absent release must contribute
-- exactly the pre-B2 projection or existing rollback receipts become stale.
-- The split-owner runner cannot replace the administrator's SECURITY DEFINER
-- function. Only accept the exact B2 definition preinstalled by its owner.
-- Keep the normal owner installation below for fresh databases.
do $install_audit$
declare
  audit_oid constant oid := 'amux.app_environment_audit(uuid)'::regprocedure;
begin
  if current_user = 'teamclu_migration_owner'
     and (select proowner from pg_catalog.pg_proc where oid=audit_oid) <> current_user::regrole then
    if not exists (
      select from pg_catalog.pg_proc p
      where p.oid=audit_oid
        and p.proowner=to_regrole('teamclu_platform_admin')
        and p.prosecdef
        and not has_schema_privilege(p.proowner,'amux','CREATE')
        -- PostgreSQL 17 pg_get_functiondef, including settings and body.
        and encode(sha256(convert_to(pg_get_functiondef(p.oid),'UTF8')),'hex')
              ='ac9f0a9cd05d846434f73ecfc37068981a1db0993c1408da8b9c75de8a855b07'
        and cardinality(p.proacl)=2
        and not exists (
          select from aclexplode(p.proacl) a
          where a.grantor<>p.proowner or a.grantee not in (p.proowner,'service_role'::regrole)
            or a.privilege_type<>'EXECUTE' or a.is_grantable
        )
        and has_function_privilege('service_role',p.oid,'EXECUTE')
        and not has_function_privilege('anon',p.oid,'EXECUTE')
        and not has_function_privilege('authenticated',p.oid,'EXECUTE')
    ) then
      raise exception 'B2 app_environment_audit preinstallation or privileges do not match';
    end if;
    return;
  end if;

create or replace function amux.app_environment_audit(p_app_id uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog set timezone='UTC' as $$
with target as (
  select a.id, a.default_environment_id, a.default_work_environment_id, a.multi_environment_enabled_at,
    a.function_naming_mode, to_jsonb(m) as migration, case when e.id is not null then
      (select to_jsonb(original) from (select e.id,e.app_id,e.name,e.code,e.branch,e.binding_revision,
        e.lifecycle,e.generation,e.desired_config_ref,e.current_deployment_id,e.latest_attempt_id,e.created_at) original)
      || case when e.frozen or e.protected then jsonb_build_object('frozen',e.frozen,'protected',e.protected)
              else '{}'::jsonb end end as environment,
    (select count(*) from amux.app_environments where app_id=a.id) as n,
    array(select to_jsonb(b) from amux.app_environment_bindings b where b.environment_id=e.id order by b.id) as bindings,
    array(select case when to_jsonb(d)->>'release_id' is null then to_jsonb(d)-'release_id' else to_jsonb(d) end
      from amux.app_environment_deployments d where d.environment_id=e.id order by d.id) as deployments
  from amux.apps a left join amux.app_environment_migrations m on m.app_id=a.id
    left join amux.app_environments e on e.id=m.initial_environment_id and e.app_id=a.id where a.id=$1
), facts as (
  select t.*, migration->'checkpoint' as cp from target t
)
select jsonb_build_object(
  'appId',id,'initialId',migration->'initial_environment_id','count',n,
  'defaultId',default_environment_id,'workId',default_work_environment_id,
  'multi',multi_environment_enabled_at is not null,'mode',function_naming_mode,
  'phase',migration->'phase','cutover',migration->'cutover_generation','revision',migration->'source_revision',
  'code',environment->'code','lifecycle',environment->'lifecycle','branch',environment->'branch',
  'generation',environment->'generation','bindingRevision',environment->'binding_revision',
  'current',cp->'current','deployed',cp->'deployed','historicalId',cp->'historicalId','recovery',cp->'recovery',
  'servingId',(select d->'source_ref' from unnest(deployments) d where d->'id'=environment->'current_deployment_id'),
  'attemptId',(select d->'source_ref' from unnest(deployments) d where d->'id'=environment->'latest_attempt_id'),
  'configValid',environment->>'desired_config_ref'=encode(sha256(convert_to((cp->'current')::text,'UTF8')),'hex')
    and not exists(select from unnest(deployments) d where d->>'source_ref'=cp->>'historicalId'
      and d->>'config_ref' is distinct from case when jsonb_typeof(cp->'deployed')='object'
        then encode(sha256(convert_to((cp->'deployed')::text,'UTF8')),'hex') end),
  'bindings',array(select jsonb_build_object(
    'kind',b->'purpose','account',b->'account_id','region',b->'region','id',b->'external_id',
    'locator',b->'resource_locator','prefix',b->'subpath','profile',b->'infra_profile','exclusive',b->'is_exclusive',
    'manager',b->'manager','generation',b->'generation','hasCredential',b->>'credential_ref' is not null,'evidence',b->'evidence')
    from unnest(bindings) b),
  'deployments',array(select jsonb_build_object(
    'id',d->'source_ref','status',d->'status','git',d->'git_sha','artifact',d->'artifact_digest',
    'recoverable',d->'recoverable','generation',d->'generation','verified',d->>'verified_at' is not null,
    'scoped',d->>'id'=amux.shadow_deployment_id($1,d->>'source_ref')::text
      and d->>'idempotency_key'='shadow:'||(d->>'source_ref'))
    from unnest(deployments) d),
  'targetRevision',encode(sha256(convert_to(to_jsonb(f)::text,'UTF8')),'hex')
) from facts f
$$;
end
$install_audit$;

-- Use the immutable (app_id,id) environment key rather than duplicating app_id
-- on every legacy deployment. B1 finish writes nullable legacy evidence, so
-- retain the sealed proof even on cancellation or failure.
create function amux.guard_release_evidence() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_table_name in ('app_releases','app_release_archive_recoveries') then
    raise exception 'immutable_release' using errcode='PT409';
  end if;
  if tg_op='UPDATE' and old.release_id is not null then
    if (new.id,new.environment_id,new.generation,new.release_id,new.config_ref)
        is distinct from (old.id,old.environment_id,old.generation,old.release_id,old.config_ref)
      or (new.git_sha is not null and new.git_sha is distinct from old.git_sha)
      or (new.artifact_digest is not null and new.artifact_digest is distinct from old.artifact_digest) then
      raise exception 'immutable_release' using errcode='PT409';
    end if;
    new.git_sha:=old.git_sha;
    new.artifact_digest:=old.artifact_digest;
  elsif new.release_id is not null and not exists(
    select from amux.app_releases r join amux.app_environments e on e.app_id=r.app_id
      join amux.app_environment_operations o on o.app_id=e.app_id and o.environment_id=e.id
      where r.id=new.release_id and e.id=new.environment_id and new.status='running'
        and o.attempt_id=new.id and o.generation=new.generation and o.actor_id=new.actor_id
        and o.state in ('awaiting_build','building') and o.finished_at is null
        and o.snapshot->'sourcePin'=r.manifest->'source'
        and r.manifest->'source'->>'commitSha'=new.git_sha and r.manifest->'artifact'->>'digest'=new.artifact_digest
  ) then raise exception 'invalid_release_reference' using errcode='PT409';
  end if;
  return new;
end $$;
create trigger immutable_release before update on amux.app_releases
  for each row execute function amux.guard_release_evidence();
create trigger deployment_release before insert or update on amux.app_environment_deployments
  for each row execute function amux.guard_release_evidence();

-- B1 upload replaces the snapshot. Carry only the admission proof forward.
create function amux.preserve_release_source() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  new.snapshot:=new.snapshot||jsonb_build_object('sourcePin',old.snapshot->'sourcePin','configRevision',old.snapshot->'configRevision');
  return new;
end $$;
create trigger preserve_release_source before update of snapshot on amux.app_environment_operations
  for each row when (old.snapshot ? 'sourcePin') execute function amux.preserve_release_source();

-- Called with the forge-verified SourcePin, never a request body. B1 locks
-- the app, checks actor and expected revision, and hashes the entire input.
create function amux.begin_environment_release(p_user uuid,p_app uuid,p_environment uuid,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare pin jsonb:=p_input->'sourcePin'; f jsonb; e amux.app_environments;
begin
  f:=amux.environment_operation(p_user,p_app,p_environment,'begin',p_input);
  select * into strict e from amux.app_environments where app_id=p_app and id=p_environment;
  if not coalesce(p_input->>'kind'='deploy' and jsonb_typeof(pin)='object'
      and pin-array['appId','appEnvironmentId','branch','bindingRevision','repositoryId','commitSha','treeSha']='{}'
      and pin->>'appId'=p_app::text and pin->>'appEnvironmentId'=p_environment::text
      and pin->>'branch'=e.branch and pin->>'bindingRevision'=e.binding_revision::text
      and pin->>'repositoryId' ~ '^(github|gitea:[A-Za-z0-9.:-]+):[1-9][0-9]*$'
      and pin->>'commitSha'=p_input->>'gitCommitSha' and pin->>'commitSha' ~ '^[0-9a-f]{40}$'
      and pin->>'treeSha' ~ '^[0-9a-f]{40}$',false) then
    raise exception 'invalid_source_pin' using errcode='PT409';
  end if;
  update amux.app_environment_operations set snapshot=snapshot||jsonb_build_object('sourcePin',pin,'configRevision',e.desired_config_ref)
    where id=(f->>'operationId')::uuid and not snapshot ? 'sourcePin';
  return f;
end $$;

-- The trusted storage adapter verifies the physical OSS version. Validate its
-- complete identity at every persistence boundary, including reclamation.
create function amux.valid_release_zip(a jsonb,app uuid) returns boolean
language sql immutable set search_path=pg_catalog as $$
 select case when jsonb_typeof(a)='object' then coalesce(
   a-array['kind','locator','digest','versionId','crc64','size']='{}' and a->>'kind'='zip'
   and a->>'locator' ~ ('^oss://[a-z0-9][a-z0-9-]{1,61}[a-z0-9]/app-releases/'||app::text||
     '/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/[0-9a-f]{64}/code[.]zip$')
   and a->>'digest' ~ '^sha256:[0-9a-f]{64}$'
   and jsonb_typeof(a->'versionId')='string' and length(a->>'versionId') between 1 and 1024
   and a->>'versionId'<>'null' and (a->>'versionId') collate "C" ~ '^[!-~]+$'
   and jsonb_typeof(a->'crc64')='string'
   and case when a->>'crc64' ~ '^(0|[1-9][0-9]{0,19})$'
       then (a->>'crc64')::numeric<=18446744073709551615 else false end
   and jsonb_typeof(a->'size')='number'
   and case when a->>'size' ~ '^[1-9][0-9]{0,15}$'
       then (a->>'size')::numeric<=9007199254740991 else false end,false)
 else false end
$$;
revoke all on function amux.valid_release_zip(jsonb,uuid) from public,anon,authenticated,service_role;

create function amux.seal_release(p_user uuid,p_app uuid,p_environment uuid,p_fence jsonb,p_manifest jsonb,p_config_revision text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  o amux.app_environment_operations; d amux.app_environment_deployments;
  artifact jsonb:=p_manifest->'artifact'; locator text:=artifact->>'locator';
  sha constant text:='^sha256:[0-9a-f]{64}$'; digest text; rid uuid;
begin
  -- Same transaction and lock order as claim. Assert also checks ownership,
  -- lease, token, generation, current role, latest attempt and protection.
  perform amux.environment_operation(p_user,p_app,p_environment,'assert',p_fence);
  select * into strict o from amux.app_environment_operations where id=(p_fence->>'operationId')::uuid;
  select * into d from amux.app_environment_deployments where environment_id=p_environment and id=o.attempt_id
    and generation=o.generation and actor_id=o.actor_id and status='running' for update;
  if not found or o.state not in ('awaiting_build','building','deploying')
    or (o.state='deploying' and d.release_id is null)
    -- B1 writes this digest on both success and failure. Reject a mismatch
    -- before binding immutable evidence so terminal transitions stay valid.
    or (o.source_ref like 'sha256:%' and o.source_ref is distinct from artifact->>'digest')
    or not (o.snapshot ? 'sourcePin') or o.snapshot->'sourcePin' is distinct from p_manifest->'source'
    or o.snapshot->>'configRevision' is distinct from p_config_revision
    or not exists(select from amux.app_environments where id=p_environment and app_id=p_app
      and branch=p_manifest->'source'->>'branch' and desired_config_ref is not distinct from p_config_revision)
    then raise exception 'release_conflict' using errcode='PT409'; end if;

  if not coalesce(p_manifest-array['source','buildInputDigest','declarationDigest','migrationDigest','artifact','configKeys']='{}'
    and p_manifest->>'buildInputDigest' ~ sha and p_manifest->>'declarationDigest' ~ sha and p_manifest->>'migrationDigest' ~ sha
    and jsonb_typeof(artifact)='object' and artifact->>'digest' ~ sha
    and (amux.valid_release_zip(artifact,p_app)
      or artifact->>'kind'='container' and artifact-array['kind','locator','digest']='{}'
        and locator ~ '^[a-z0-9.-]+(:[0-9]+)?/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$'
        and split_part(locator,'@',2)=artifact->>'digest')
    and locator !~ '(^|/)[.]{1,2}(/|$)' and jsonb_typeof(p_manifest->'configKeys')='array',false) then
    raise exception 'invalid_release' using errcode='PT400';
  end if;
  if exists(select from jsonb_array_elements_text(p_manifest->'configKeys') k
      where k is null or k !~ '^[A-Za-z_][A-Za-z0-9_]*$') then
    raise exception 'invalid_release_keys' using errcode='PT400';
  end if;
  -- Fixed JSONB object ordering, ASCII key list sorted in C order. Only
  -- canonical integers, strings and arrays enter the digest.
  if p_manifest->'configKeys' <> (select coalesce(jsonb_agg(distinct k collate "C" order by k collate "C"),'[]')
      from jsonb_array_elements_text(p_manifest->'configKeys') k) then
    raise exception 'invalid_release_keys' using errcode='PT400';
  end if;
  digest:='sha256:'||encode(sha256(convert_to(p_manifest::text,'UTF8')),'hex');
  if d.release_id is not null then
    if not exists(select from amux.app_releases where id=d.release_id and app_id=p_app
      and manifest_digest=digest and manifest=p_manifest) then raise exception 'release_conflict' using errcode='PT409'; end if;
    return jsonb_build_object('releaseId',d.release_id);
  end if;
  -- A new attempt can reuse an existing release verbatim. It cannot
  -- mint another manifest for an object belonging to an earlier attempt.
  if artifact->>'kind'='zip' and split_part(locator,'/',6)<>d.id::text
    and not exists(select from amux.app_releases where app_id=p_app
      and manifest_digest=digest and manifest=p_manifest) then
    raise exception 'release_conflict' using errcode='PT409';
  end if;
  insert into amux.app_releases(app_id,manifest_digest,manifest) values(p_app,digest,p_manifest)
    on conflict(app_id,manifest_digest) do nothing;
  select id into strict rid from amux.app_releases where app_id=p_app and manifest_digest=digest and manifest=p_manifest;
  update amux.app_environment_deployments set release_id=rid,config_ref=p_config_revision,
    git_sha=o.source_sha,artifact_digest=artifact->>'digest' where id=d.id;
  return jsonb_build_object('releaseId',rid);
end $$;

revoke all on function amux.guard_release_evidence(),amux.preserve_release_source(),
  amux.begin_environment_release(uuid,uuid,uuid,jsonb),amux.seal_release(uuid,uuid,uuid,jsonb,jsonb,text)
  from public,anon,authenticated,service_role;
grant execute on function amux.begin_environment_release(uuid,uuid,uuid,jsonb),
  amux.seal_release(uuid,uuid,uuid,jsonb,jsonb,text) to service_role;
