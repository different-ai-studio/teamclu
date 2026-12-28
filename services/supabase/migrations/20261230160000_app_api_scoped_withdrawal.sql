-- The writer may have committed externally even when no provider exists.
-- Preserve the reservation and its original key job for explicit reconciliation.
create table amux.app_api_scoped_withdrawals (
  request_id uuid primary key default gen_random_uuid(),
  operation_id uuid not null, gateway_environment_id uuid not null,
  team_id uuid not null, app_id uuid not null, app_environment_id uuid not null,
  generation bigint not null, binding_revision bigint not null,
  reservation_id uuid not null unique, job_id uuid unique references amux.app_api_scoped_key_jobs(id),
  role text not null, revision integer not null, version integer not null,
  secret_id uuid, key_id text, thumbprint text,
  suspended_at timestamptz not null default clock_timestamp(),
  removal_requested_at timestamptz, removal_generation bigint, removal_hash text, removed_at timestamptz,
  acknowledged_at timestamptz, observed_at timestamptz, gateway_generation bigint, snapshot_hash text,
  check (removed_at is null or removal_requested_at is not null),
  check (acknowledged_at is null or job_id is null or removed_at is not null)
);
create index scoped_withdrawal_operation on amux.app_api_scoped_withdrawals(operation_id,gateway_environment_id);
create index scoped_withdrawal_pending on amux.app_api_scoped_withdrawals(gateway_environment_id,suspended_at)
  where acknowledged_at is null;
create table amux.app_api_withdrawal_queue (
  gateway_environment_id uuid not null, operation_id uuid not null,
  due_at timestamptz not null, attempts integer not null default 0,
  primary key(gateway_environment_id,operation_id)
);
create index scoped_withdrawal_due on amux.app_api_withdrawal_queue(gateway_environment_id,due_at,operation_id);
alter table amux.app_api_scoped_withdrawals enable row level security;
alter table amux.app_api_withdrawal_queue enable row level security;
revoke all on amux.app_api_scoped_withdrawals,amux.app_api_withdrawal_queue
  from public,anon,authenticated,service_role;

-- Unregistered keys lack the identity FK which normally prevents A1
-- operations or recycling while a reference still exists.
create or replace function amux.guard_api_retained_references() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from amux.app_api_environment_identities i where i.app_id=new.app_id
      and (new.environment_id is null or new.environment_id=i.app_environment_id))
    or exists(select from amux.app_api_scoped_key_jobs j where j.app_id=new.app_id
      and (new.environment_id is null or new.environment_id=j.app_environment_id)
      and j.public_key_pem is null and not exists(select from amux.app_api_scoped_withdrawals w
        where w.job_id=j.id and w.acknowledged_at is not null)) then
    raise exception 'api_withdrawal_required' using errcode=case
      when tg_table_name='app_recycle_batches' then 'PT409' else '55000' end;
  end if;
  return new;
end $$;

create or replace function amux.app_api_mark_scoped_job() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  new.scoped_required:=exists(select from amux.app_api_environment_edges
    where gateway_environment_id=new.environment_id and scoped_projection)
    or exists(select from amux.app_api_withdrawal_queue where gateway_environment_id=new.environment_id);
  return new;
end $$;

-- Lifecycle invalidation is independent of the target administrator's
-- explicit revoke. Record the operation and its actor as such.
alter table amux.app_api_environment_edge_audit
  drop constraint app_api_environment_edge_audit_action_check,
  add constraint app_api_environment_edge_audit_action_check
    check(action in ('prepare','begin','caller','provider','gateway','revoke','undeploy'));

-- Runs after api_uninstall_guard, under the same B1 app and environment locks.
-- A placement or any history of scoped use makes all identities in this
-- operation subject to the stronger proof. Staging-only 4B.2 stays unchanged.
create function amux.app_api_capture_withdrawals() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare team uuid; gw uuid;
begin
  if not exists(select from amux.app_api_scoped_placements where app_environment_id=new.environment_id)
    and not exists(select from amux.app_api_scoped_key_jobs where app_environment_id=new.environment_id)
    and not exists(select from amux.app_api_environment_edges where scoped_projection
      and new.environment_id in (caller_app_environment_id,target_app_environment_id))
    then return new; end if;
  select team_id into strict team from amux.apps where id=new.app_id;
  -- Do not let a redeploy resume grant intents with replacement credentials.
  with revoked as (
    update amux.app_api_environment_edges set revoked_at=clock_timestamp(),current_request=null,confirmed_request=null
      where scoped_projection and revoked_at is null
        and new.environment_id in (caller_app_environment_id,target_app_environment_id)
      returning id
  )
  insert into amux.app_api_environment_edge_audit(edge_id,request_id,actor_id,action)
    select id,new.id,new.actor_id,'undeploy' from revoked;

  insert into amux.app_api_scoped_withdrawals(request_id,operation_id,gateway_environment_id,team_id,app_id,
    app_environment_id,generation,binding_revision,reservation_id,role,revision,version,secret_id,
    key_id,thumbprint,suspended_at,job_id)
  select r.request_id,new.id,r.gateway_environment_id,team,r.app_id,r.app_environment_id,r.generation,
    r.binding_revision,r.reservation_id,r.role,r.revision,r.version,r.secret_id,r.key_id,r.thumbprint,r.suspended_at,j.id
    from amux.app_api_identity_retirements r left join amux.app_api_scoped_key_jobs j
      on j.reservation_id=r.reservation_id and j.key_id=r.key_id and j.public_key_pem is not null
    where r.operation_id=new.id;

  -- A staged provider has no safe writer handoff. Abort admission in this
  -- transaction, including all suspensions and gateway queue changes.
  if exists(select from amux.app_api_scoped_withdrawals where operation_id=new.id
      and role='provider' and job_id is null) then
    raise exception 'scoped_provider_job_required' using errcode='55000';
  end if;

  -- Include failed, expired, unknown and older generations. Even a previously
  -- unclaimed job could race the inventory read. Never infer absence from TTL.
  insert into amux.app_api_scoped_withdrawals(operation_id,gateway_environment_id,team_id,app_id,
    app_environment_id,generation,binding_revision,reservation_id,role,revision,version,key_id,job_id)
  select new.id,j.gateway_environment_id,j.team_id,j.app_id,j.app_environment_id,new.generation,
    new.binding_revision,j.reservation_id,'provider',1,1,j.key_id,j.id
    from amux.app_api_scoped_key_jobs j where j.app_environment_id=new.environment_id and j.public_key_pem is null
    and not exists(select from amux.app_api_scoped_withdrawals where job_id=j.id);

  for gw in insert into amux.app_api_withdrawal_queue(gateway_environment_id,operation_id,due_at)
    select gateway_environment_id,new.id,min(suspended_at) from amux.app_api_scoped_withdrawals
      where operation_id=new.id group by gateway_environment_id order by gateway_environment_id
      returning gateway_environment_id loop
    new.activation_retry_at:='infinity';
    perform amux.app_api_queue_scoped_gateway(gw,team,new.app_id);
  end loop;
  return new;
end $$;
create trigger api_uninstall_scoped before insert on amux.app_environment_operations
  for each row when (new.kind='undeploy') execute function amux.app_api_capture_withdrawals();

-- Do not infer proof for operations admitted before the capture trigger.
-- Reconcile any pre-existing scoped uninstall before applying this migration.
do $$
begin
  if exists(select from amux.app_environment_operations o where o.kind='undeploy' and o.finished_at is null
    and (exists(select from amux.app_api_scoped_key_jobs where app_environment_id=o.environment_id)
      or exists(select from amux.app_api_scoped_placements where app_environment_id=o.environment_id)
      or exists(select from amux.app_api_environment_edges where scoped_projection
        and o.environment_id in (caller_app_environment_id,target_app_environment_id)))) then
    raise exception 'scoped_uninstall_in_progress' using errcode='55000';
  end if;
end $$;

-- Reserve a poll slot before external work. A lost response backs off too.
create function amux.app_api_pending_withdrawals(gateway uuid,max_rows integer)
returns setof uuid language plpgsql security definer set search_path=pg_catalog as $$
declare q amux.app_api_withdrawal_queue;
begin
  if max_rows is null or max_rows not between 1 and 100 then
    raise exception 'invalid_withdrawal_limit' using errcode='22023';
  end if;
  for q in select * from amux.app_api_withdrawal_queue where gateway_environment_id=gateway
      and due_at<=statement_timestamp() order by due_at,operation_id limit max_rows for update skip locked loop
    update amux.app_api_withdrawal_queue set attempts=least(6,attempts+1),
      due_at=clock_timestamp()+make_interval(secs=>least(60,2<<attempts))
      where gateway_environment_id=gateway and operation_id=q.operation_id;
    return next q.operation_id;
  end loop;
end $$;

create function amux.app_api_withdrawal_metrics(gateway uuid)
returns jsonb language sql security definer set search_path=pg_catalog as $$
  select jsonb_build_object('pendingCount',count(*),'oldestPendingAt',min(suspended_at))
    from amux.app_api_scoped_withdrawals where gateway_environment_id=gateway and acknowledged_at is null
$$;

-- Before finish the controller needs the identities to remove, but a null
-- snapshot cannot authorize removal of signing material or a B1 handoff.
create view amux.app_api_withdrawal_proofs as
  select w.request_id,w.operation_id,w.gateway_environment_id,r.acknowledged_at published_at,
    jsonb_build_object('requestId',w.request_id,'operationId',w.operation_id,'teamId',w.team_id,
      'appId',w.app_id,'appEnvironmentId',w.app_environment_id,'gatewayEnvironmentId',w.gateway_environment_id,
      'generation',w.generation::text,'bindingRevision',w.binding_revision::text,'reservationId',w.reservation_id,
      'role',w.role,'revision',w.revision,'version',w.version,'keyId',w.key_id,'secretId',w.secret_id,
      'thumbprint',w.thumbprint,'jobId',w.job_id,'gatewayGeneration',g.generation::text,
      'snapshotHash',r.snapshot_hash,'suspendedAt',w.suspended_at,'removalRequestedAt',
      case when w.removed_at is not null or (w.removal_requested_at>clock_timestamp()-interval '60 seconds'
        and (w.removal_generation,w.removal_hash)=(g.generation,r.snapshot_hash))
        then w.removal_requested_at end,
      'removedAt',w.removed_at,'kind',case when w.role='provider' and w.thumbprint is null
        then 'pendingKey' else 'identity' end) proof
  from amux.app_api_scoped_withdrawals w
    join amux.app_environment_operations o on o.id=w.operation_id and o.finished_at is null and o.kind='undeploy'
      and (o.app_id,o.environment_id,o.generation,o.binding_revision)
        =(w.app_id,w.app_environment_id,w.generation,w.binding_revision)
    join amux.app_environments e on e.id=w.app_environment_id
      and (e.app_id,e.generation,e.binding_revision)=(w.app_id,w.generation,w.binding_revision)
    join amux.app_api_environments g on g.id=w.gateway_environment_id
    left join amux.app_api_jobs j on j.environment_id=g.id and j.generation=g.generation
      and j.scoped_required and j.state='succeeded' and j.publisher_ack_lease_fingerprint is not null
      and j.stage_one_publisher_owned and g.direct_write_hash is null and g.generation=g.applied_generation
    left join amux.app_api_gateway_releases r on r.job_id=j.id and r.publisher_instance='cloud-api-direct-v1'
      and r.snapshot_hash=j.publisher_snapshot_hash and r.direct_routes_hash is not null
  where w.acknowledged_at is null;
revoke all on amux.app_api_withdrawal_proofs from public,anon,authenticated,service_role;

create function amux.app_api_scoped_withdrawal_challenges(op uuid,gateway uuid)
returns jsonb language sql security definer set search_path=pg_catalog,pg_temp set timezone='UTC' as $$
  select coalesce(jsonb_agg(proof order by operation_id,request_id),'[]'::jsonb)
    from amux.app_api_withdrawal_proofs where gateway_environment_id=gateway and (op is null or operation_id=op)
$$;

-- An old service token must not unlock an operation via the staging echo.
alter function amux.app_api_confirm_withdrawal(jsonb) rename to app_api_confirm_staged_withdrawal;
revoke all on function amux.app_api_confirm_staged_withdrawal(jsonb) from public,anon,authenticated,service_role;
create function amux.app_api_confirm_withdrawal(proof jsonb) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from amux.app_api_scoped_withdrawals where request_id=(proof->>'requestId')::uuid)
    then return false; end if;
  return amux.app_api_confirm_staged_withdrawal(proof);
exception when invalid_text_representation then return false;
end $$;

create function amux.app_api_record_withdrawal(evidence jsonb,observed timestamptz,enqueue boolean)
returns boolean language plpgsql set search_path=pg_catalog set timezone='UTC' set lock_timeout='500ms' as $$
declare w amux.app_api_scoped_withdrawals; published timestamptz;
begin
  select * into w from amux.app_api_scoped_withdrawals where request_id=(evidence->>'requestId')::uuid;
  if not found then return false; end if;
  perform amux.lock_environment_snapshots(array[w.app_id],array[w.app_environment_id]);
  perform from amux.app_environment_operations where id=w.operation_id and finished_at is null for update;
  if not found then return false; end if;
  perform from amux.app_api_environments where id=w.gateway_environment_id for share;
  select * into strict w from amux.app_api_scoped_withdrawals where request_id=w.request_id for update;
  select published_at into published from amux.app_api_withdrawal_proofs
    where request_id=w.request_id and proof=evidence;
  if published is null or observed is null or observed<greatest(w.suspended_at,published,w.removed_at)
    or observed>clock_timestamp() or observed<=clock_timestamp()-interval '60 seconds'
    or exists(select from amux.app_api_environment_edges where scoped_projection and revoked_at is null
      and gateway_environment_id=w.gateway_environment_id
      and w.app_environment_id in (caller_app_environment_id,target_app_environment_id))
    then return false; end if;
  if enqueue then
    if w.job_id is null or w.removed_at is not null then return false; end if;
    update amux.app_api_scoped_withdrawals set
      removal_requested_at=coalesce((evidence->>'removalRequestedAt')::timestamptz,observed),
      removal_generation=(evidence->>'gatewayGeneration')::bigint,removal_hash=evidence->>'snapshotHash'
      where request_id=w.request_id;
    return true;
  end if;
  if w.job_id is not null and w.removed_at is null then return false; end if;
  if w.role='caller' or w.thumbprint is not null then
    update amux.app_api_identity_retirements set acknowledged_at=clock_timestamp()
      where request_id=w.request_id and retired_at is null and acknowledged_at is null
        and exists(select from jsonb_array_elements(amux.app_api_withdrawal_challenges(w.operation_id)) c
          where c->>'requestId'=w.request_id::text);
    if not found then return false; end if;
  end if;
  update amux.app_api_scoped_withdrawals set acknowledged_at=clock_timestamp(),observed_at=observed,
    gateway_generation=(evidence->>'gatewayGeneration')::bigint,snapshot_hash=evidence->>'snapshotHash'
    where request_id=w.request_id;
  delete from amux.app_api_withdrawal_queue where operation_id=w.operation_id
    and gateway_environment_id=w.gateway_environment_id and not exists(
      select from amux.app_api_scoped_withdrawals where operation_id=w.operation_id
        and gateway_environment_id=w.gateway_environment_id and acknowledged_at is null);
  -- Version the operation on every ACK, including partial ones, to fence
  -- concurrent repeatable-read observers and avoid missed wakeups.
  update amux.app_environment_operations set activation_retry_at=case
    when exists(select from amux.app_api_withdrawal_queue where operation_id=w.operation_id)
      then 'infinity'::timestamptz else null end where id=w.operation_id;
  return true;
exception when invalid_text_representation or sqlstate 'PT404' then return false;
end $$;

create function amux.app_api_request_scoped_removal(proof jsonb,observed_at timestamptz)
returns boolean language sql security definer set search_path=pg_catalog as $$
  select amux.app_api_record_withdrawal(proof,observed_at,true)
$$;
create function amux.app_api_confirm_scoped_withdrawal(proof jsonb,observed_at timestamptz)
returns boolean language sql security definer set search_path=pg_catalog as $$
  select amux.app_api_record_withdrawal(proof,observed_at,false)
$$;

-- 'infinity' excludes work from list, but a worker holding a fence can
-- still call claim directly, including when there was no registered key.
create function amux.app_api_require_scoped_withdrawal() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from amux.app_api_scoped_withdrawals where operation_id=new.id and acknowledged_at is null)
    then raise exception 'api_withdrawal_required' using errcode='55000'; end if;
  return new;
end $$;
create trigger api_await_scoped_withdrawal before update of snapshot,state,lease_until on amux.app_environment_operations
  for each row when (new.kind='undeploy' and old.finished_at is null)
  execute function amux.app_api_require_scoped_withdrawal();

revoke all on function amux.app_api_capture_withdrawals(),amux.app_api_require_scoped_withdrawal(),
  amux.app_api_record_withdrawal(jsonb,timestamptz,boolean),amux.app_api_confirm_withdrawal(jsonb),
  amux.app_api_pending_withdrawals(uuid,integer),amux.app_api_withdrawal_metrics(uuid),
  amux.app_api_scoped_withdrawal_challenges(uuid,uuid),amux.app_api_request_scoped_removal(jsonb,timestamptz),
  amux.app_api_confirm_scoped_withdrawal(jsonb,timestamptz) from public,anon,authenticated,service_role;
grant execute on function amux.app_api_confirm_withdrawal(jsonb),
  amux.app_api_pending_withdrawals(uuid,integer),amux.app_api_withdrawal_metrics(uuid),
  amux.app_api_scoped_withdrawal_challenges(uuid,uuid),amux.app_api_request_scoped_removal(jsonb,timestamptz),
  amux.app_api_confirm_scoped_withdrawal(jsonb,timestamptz) to service_role;
