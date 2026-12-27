-- A1. Nothing switches on installation. Collect new inventory after applying:
-- the old source digest omitted membership status, parts of the projection,
-- and completed jobs. Keep the public inventory shape and expose only a digest.
alter function amux.app_environment_inventory(uuid) rename to legacy_environment_inventory;
revoke all on function amux.legacy_environment_inventory(uuid) from public,anon,authenticated,service_role;

-- Stage 2C snapshots pin both endpoints, even before an API edge exists.
create function amux.environment_confirmations(aid uuid)
returns table(id uuid,status text,expires_at timestamptz,decided_at timestamptz)
language sql stable set search_path=pg_catalog as $$
  select c.id,c.status,c.expires_at,c.decided_at from amux.app_api_confirmations c
  where c.app_id=aid or aid::text in (c.preview->>'targetAppId',c.preview->>'callerAppId')
$$;
revoke all on function amux.environment_confirmations(uuid) from public,anon,authenticated,service_role;

create function amux.app_environment_inventory(p_app_id uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog set timezone='UTC' as $$
with legacy as materialized (select amux.legacy_environment_inventory($1) as body)
select body || jsonb_build_object('revision',encode(sha256(convert_to(jsonb_build_array(
  body->'revision',
  to_jsonb(a)-array['updated_at','storage_bytes','storage_counted_at','default_environment_id','default_work_environment_id','multi_environment_enabled_at','deploy_token'],
  array(select jsonb_build_array(x.id,m.status,g.status,g.owner_member_id)
    from amux.actors x join amux.teams t on t.id=x.team_id
    left join amux.members m on m.id=x.id left join amux.agents g on g.id=x.id
    where t.oid=a.org_id order by x.id),
  array(select to_jsonb(r) from amux.app_member_access r where app_id=$1 order by id),
  array(select to_jsonb(c) from amux.environment_confirmations($1) c order by id),
  array(select jsonb_build_array(id,status,stage,attempts) from amux.app_copy_jobs
    where $1 in (source_app_id,target_app_id) order by id),
  array(select jsonb_build_array(id,state) from amux.app_api_jobs where app_id=$1 order by id),
  array(select key from amux.app_api_operation_receipts where app_id=$1 order by key),
  array(select key from amux.app_api_catalog_receipts where app_id=$1 order by key)
)::text,'UTF8')),'hex'))
from amux.apps a cross join legacy where a.id=$1
$$;
revoke all on function amux.app_environment_inventory(uuid) from public,anon,authenticated;
grant execute on function amux.app_environment_inventory(uuid) to service_role;

-- A successful second environment is a permanent compatibility boundary.
create function amux.keep_environment_enablement() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  if old.multi_environment_enabled_at is not null and
     new.multi_environment_enabled_at is distinct from old.multi_environment_enabled_at then
    raise exception 'multi_environment_irreversible' using errcode='55000';
  end if;
  return new;
end $$;
revoke all on function amux.keep_environment_enablement() from public,anon,authenticated,service_role;
create trigger keep_environment_enablement before update of multi_environment_enabled_at on amux.apps
  for each row execute function amux.keep_environment_enablement();

-- Record the first additional identity even if it is later removed. Serialize
-- concurrent first inserts without upgrading their FK key-share locks.
create function amux.remember_additional_environment() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform from amux.apps where id=new.app_id for no key update nowait;
  if exists(select from amux.app_environments where app_id=new.app_id and id<>new.id) then
    update amux.apps set multi_environment_enabled_at=clock_timestamp()
      where id=new.app_id and multi_environment_enabled_at is null;
  end if;
  return new;
end $$;
revoke all on function amux.remember_additional_environment() from public,anon,authenticated,service_role;
create trigger remember_additional_environment after insert on amux.app_environments
  for each row execute function amux.remember_additional_environment();

-- Capture normal runtime activity only under the cutover locks. It must
-- block rollback without invalidating shadow or active resume verification.
create function amux.environment_activity_revision(aid uuid) returns text
language sql stable set search_path=pg_catalog set timezone='UTC' as $$
  select encode(sha256(convert_to(jsonb_build_array(
    a.storage_bytes,a.storage_counted_at,
    array(select jsonb_build_array(id,last_run_at,next_run_at,updated_at)
      from amux.app_cron_jobs where app_id=$1 order by id),
    array(select id from amux.app_cron_runs where app_id=$1 order by id)
  )::text,'UTF8')),'hex') from amux.apps a where a.id=$1
$$;
revoke all on function amux.environment_activity_revision(uuid) from public,anon,authenticated,service_role;

-- Append only. The target digest includes the migration checkpoint, so store
-- the result separately. No app deletion can turn an old request into a new one.
create table amux.app_environment_cutovers (
  app_id uuid not null,
  generation bigint not null,
  initial_id uuid not null,
  deployment text not null check(deployment in ('dev','prod')),
  run_id text not null check(run_id ~ '^[A-Za-z0-9_-]{1,80}$'),
  phase text not null check(phase in ('active','shadow')),
  source_revision text not null,
  target_revision text not null,
  api_revision text not null,
  result_revision text not null,
  activity_revision text not null,
  changed_at timestamptz not null default clock_timestamp(),
  primary key(app_id,generation)
);
alter table amux.app_environment_cutovers enable row level security;
revoke all on amux.app_environment_cutovers from public,anon,authenticated,service_role;

create function amux.app_environment_cutover(p_app_id uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog set timezone='UTC' as $$
  select jsonb_build_object('appId',app_id,'initialId',initial_id,'deployment',deployment,'runId',run_id,
    'phase',phase,'generation',generation,'sourceRevision',source_revision,'targetRevision',target_revision,
    'apiRevision',api_revision,'resultRevision',result_revision,'changedAt',changed_at)
  from amux.app_environment_cutovers where app_id=$1 order by generation desc limit 1
$$;

create function amux.switch_app_environment(p_app_id uuid,p_revision text,p_generation bigint,
  p_target_revision text,p_api_revision text,p_initial_id uuid,p_deployment text,p_run_id text,p_revert boolean)
returns bigint language plpgsql set search_path=pg_catalog set timezone='UTC' as $$
declare
  m amux.app_environment_migrations;
  before_state jsonb;
  after_state jsonb;
  inv jsonb;
  prior amux.app_environment_cutovers;
  next_phase text:=case when p_revert then 'shadow' else 'active' end;
  next_generation bigint:=p_generation+1;
begin
  -- Refresh the snapshot after locking. A repeatable-read caller could have
  -- taken its snapshot before a writer committed and released these locks.
  if current_setting('transaction_isolation') <> 'read committed'
    or not coalesce(p_deployment in ('dev','prod') and p_run_id ~ '^[A-Za-z0-9_-]{1,80}$'
      and p_generation=case when p_revert then 1 else 0 end and p_initial_id is not null
      and p_revision is not null and p_api_revision is not null and p_target_revision is not null,false)
    then raise exception 'cutover_mismatch' using errcode='55000'; end if;

  perform from amux.apps where id=p_app_id for update nowait;
  select * into m from amux.app_environment_migrations where app_id=p_app_id for update nowait;
  if m.phase is distinct from (case when p_revert then 'active' else 'shadow' end)
     or m.initial_environment_id is distinct from p_initial_id or m.source_revision is distinct from p_revision
     or m.cutover_generation<>p_generation then raise exception 'cutover_mismatch' using errcode='55000'; end if;
  perform from amux.app_environments where id=p_initial_id for update nowait;
  -- Cover phantoms (including shared membership, Copy without FKs, and
  -- confirmations outside the existing closure). Never wait on a worker.
  lock table amux.teams,amux.actors,amux.members,amux.agents,amux.app_member_access,
    amux.app_delegations,amux.app_grants,amux.app_env_vars,amux.app_forge_repos,
    amux.app_cron_jobs,amux.app_cron_runs,amux.app_copy_jobs,amux.app_lifecycle_operations,
    amux.app_api_confirmations,amux.app_api_operation_receipts,amux.app_api_catalog_receipts,
    amux.app_environment_bindings,amux.app_environment_deployments in share mode nowait;

  inv:=amux.app_environment_inventory(p_app_id);
  if inv->'operations' is distinct from '[]'::jsonb
    or exists(select from amux.app_lifecycle_operations where app_id=p_app_id and status<>'succeeded')
    or exists(select from amux.app_environment_deployments where environment_id=p_initial_id and status in ('pending','running'))
    or exists(select from amux.environment_confirmations(p_app_id) where status='pending' and expires_at>clock_timestamp())
    then raise exception 'cutover_busy' using errcode='55000'; end if;

  before_state:=amux.app_environment_audit(p_app_id);
  if inv->>'revision' is distinct from p_revision or before_state->>'targetRevision' is distinct from p_target_revision
    or not coalesce(before_state @> jsonb_build_object('count',1,'initialId',p_initial_id,'defaultId',p_initial_id,
      'workId',p_initial_id,'multi',false,'lifecycle','active','generation',p_generation,
      'bindingRevision',0,'configValid',true) and before_state->>'mode'<>'environment_code',false)
    then raise exception 'cutover_mismatch' using errcode='55000'; end if;

  select * into prior from amux.app_environment_cutovers where app_id=p_app_id order by generation desc limit 1;
  if (not p_revert and found) or (p_revert and
    row(prior.phase,prior.generation,prior.deployment,prior.run_id,prior.initial_id,
        prior.source_revision,prior.result_revision,prior.api_revision,prior.activity_revision)
    is distinct from row('active'::text,p_generation,p_deployment,p_run_id,p_initial_id,
        p_revision,p_target_revision,p_api_revision,amux.environment_activity_revision(p_app_id)))
    then raise exception 'cutover_mismatch' using errcode='55000'; end if;

  -- Locks all component apps, API tables, links and secrets until commit.
  perform amux.assert_api_environment_edges(p_app_id,p_api_revision);
  if exists(select from jsonb_array_elements_text(amux.app_environment_api_evidence(p_app_id)->'appIds') i
      cross join lateral amux.environment_confirmations(i::uuid) c
      where c.status='pending' and c.expires_at>clock_timestamp())
    then raise exception 'cutover_busy' using errcode='55000'; end if;

  -- Shadow already set both defaults. Keep them under the apps row lock:
  -- even a no-op UPDATE would fire legacy timestamp and projection triggers.
  -- cutover_generation is the routing epoch. Resource generation stays zero.
  update amux.app_environments set generation=next_generation where id=p_initial_id;
  update amux.app_environment_migrations set phase=next_phase,cutover_generation=next_generation
    where app_id=p_app_id;
  after_state:=amux.app_environment_audit(p_app_id);
  if after_state-'targetRevision' is distinct from
     ((before_state-'targetRevision')||jsonb_build_object('phase',next_phase,'generation',next_generation,'cutover',next_generation))
     or amux.app_environment_source_revision(p_app_id) is distinct from p_revision
     or amux.app_environment_api_evidence(p_app_id)->>'revision' is distinct from p_api_revision
    then raise exception 'cutover_mismatch' using errcode='55000'; end if;
  insert into amux.app_environment_cutovers(app_id,generation,initial_id,deployment,run_id,phase,
    source_revision,target_revision,api_revision,result_revision,activity_revision)
  values(p_app_id,next_generation,p_initial_id,p_deployment,p_run_id,next_phase,
    p_revision,p_target_revision,p_api_revision,after_state->>'targetRevision',amux.environment_activity_revision(p_app_id));
  return next_generation;
end $$;
revoke all on function amux.switch_app_environment(uuid,text,bigint,text,text,uuid,text,text,boolean)
  from public,anon,authenticated,service_role;

create function amux.activate_app_environment(p_app_id uuid,p_revision text,p_generation bigint,
  p_target_revision text,p_api_revision text,p_initial_id uuid,p_deployment text,p_run_id text)
returns bigint language sql security definer set search_path=pg_catalog as $$
  select amux.switch_app_environment($1,$2,$3,$4,$5,$6,$7,$8,false)
$$;
create function amux.revert_app_environment(p_app_id uuid,p_revision text,p_generation bigint,
  p_target_revision text,p_api_revision text,p_initial_id uuid,p_deployment text,p_run_id text)
returns bigint language sql security definer set search_path=pg_catalog as $$
  select amux.switch_app_environment($1,$2,$3,$4,$5,$6,$7,$8,true)
$$;
revoke all on function amux.activate_app_environment(uuid,text,bigint,text,text,uuid,text,text),
  amux.revert_app_environment(uuid,text,bigint,text,text,uuid,text,text),amux.app_environment_cutover(uuid)
  from public,anon,authenticated;
grant execute on function amux.activate_app_environment(uuid,text,bigint,text,text,uuid,text,text),
  amux.revert_app_environment(uuid,text,bigint,text,text,uuid,text,text),amux.app_environment_cutover(uuid)
  to service_role;
