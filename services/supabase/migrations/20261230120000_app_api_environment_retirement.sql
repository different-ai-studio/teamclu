-- Only scoped identities participate. B1 still rejects legacy dependencies.
-- Tombstones outlive both credentials and the B1 operations purged with an App.
create table amux.app_api_identity_retirements (
  reservation_id uuid primary key,
  operation_id uuid not null,
  request_id uuid not null unique default gen_random_uuid(),
  app_id uuid not null, app_environment_id uuid not null, gateway_environment_id uuid not null,
  role text not null, generation bigint not null, binding_revision bigint not null,
  revision integer not null, version integer not null,
  secret_id uuid unique, ciphertext_digest bytea, key_id text, thumbprint text unique,
  suspended_at timestamptz not null, acknowledged_at timestamptz, retired_at timestamptz,
  unique(operation_id,gateway_environment_id,role),
  unique(gateway_environment_id,key_id),
  check(retired_at is null or acknowledged_at is not null)
);
create index api_retired_material on amux.app_api_identity_retirements(ciphertext_digest);
create table amux.app_api_issuance_requests (
  request_id uuid primary key, reservation_id uuid not null, generation bigint not null
);
alter table amux.app_api_identity_retirements enable row level security;
alter table amux.app_api_issuance_requests enable row level security;
revoke all on amux.app_api_identity_retirements,amux.app_api_issuance_requests
  from public,anon,authenticated,service_role;

-- Serialize on the B1 environment. A2 creates the sealed candidate off-lock.
-- On retry the losing candidate is discarded, even across a normal redeploy.
create function amux.app_api_issue_environment_caller(p_gateway uuid,p_app uuid,p_env uuid,
  p_generation bigint,p_request uuid,p_secret uuid,p_ciphertext text)
returns uuid language plpgsql security definer set search_path=pg_catalog as $$
declare rid uuid; prior amux.app_api_issuance_requests; sid uuid;
begin
  perform amux.lock_environment_snapshots(array[p_app],array[p_env]);
  if not exists(select from amux.app_environments where id=p_env and generation=p_generation)
    or p_request is null or p_secret is null or nullif(p_ciphertext,'') is null
    or not exists(select from amux.app_secret_mode where singleton and enabled for share)
  then raise exception 'stale_api_issuance' using errcode='PT409'; end if;
  select * into prior from amux.app_api_issuance_requests where request_id=p_request;
  select reservation_id,secret_id into rid,sid from amux.app_api_environment_identities
    where (environment_id,app_id,app_environment_id,role)=(p_gateway,p_app,p_env,'caller');
  if prior.request_id is not null and (prior.reservation_id,prior.generation) is distinct from (rid,p_generation)
    then raise exception 'stale_api_issuance' using errcode='PT409'; end if;
  if rid is null then
    sid:=p_secret;
    insert into amux.app_secrets(id,app_id,app_environment_id,kind,ciphertext,encryption_version)
      values(sid,p_app,p_env,'app_api_caller:'||p_gateway||':'||p_app||':v1',p_ciphertext,2);
  elsif (amux.app_api_environment_identity(p_gateway,p_app,p_env,'caller')).reservation_id is distinct from rid then
    raise exception 'unavailable_identity' using errcode='PT409';
  end if;
  rid:=amux.app_api_stage_environment_identity(p_gateway,p_app,p_env,'caller',sid,null,null);
  if prior.request_id is null then
    insert into amux.app_api_issuance_requests values(p_request,rid,p_generation);
  end if;
  return rid;
end $$;

-- Protect the A2 slot even when a trusted writer inserts the Secret before
-- staging its identity. Follow B1's app then environment lock order and
-- recheck after locking, since the uninstall insert guard runs earlier.
create function amux.reject_retired_api_secret() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if starts_with(new.kind,'app_api_caller:') and new.app_environment_id is not null then
    perform from amux.apps where id=new.app_id for no key update nowait;
    perform from amux.app_environments where app_id=new.app_id and id=new.app_environment_id
      for no key update nowait;
    if exists(select from amux.app_environment_operations where environment_id=new.app_environment_id
        and kind='undeploy' and finished_at is null)
      then raise exception 'invalid_runtime_secret' using errcode='55000'; end if;
  end if;
  if exists(select from amux.app_api_identity_retirements where secret_id=new.id
      or ciphertext_digest=sha256(convert_to(new.ciphertext,'UTF8')))
    then raise exception 'retired_identity' using errcode='23514'; end if;
  return new;
end $$;
revoke all on function amux.reject_retired_api_secret() from public,anon,authenticated,service_role;
create trigger reject_retired_api_secret before insert on amux.app_secrets
  for each row execute function amux.reject_retired_api_secret();

-- Existing INSERT/UPDATE guards remain in force. Only release the exact row
-- whose matching successful operation is currently being finalized.
create function amux.api_retirement_guard() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_op='DELETE' then
    if not exists(select from amux.app_api_identity_retirements r
        join amux.app_environment_operations o on o.id=r.operation_id
        where r.reservation_id=old.reservation_id and r.retired_at is null and r.acknowledged_at is not null
        and o.state='succeeded' and o.kind='undeploy' and o.finished_at is not null
        and (o.app_id,o.environment_id,o.generation,o.binding_revision)=
            (old.app_id,old.app_environment_id,r.generation,r.binding_revision)
        and (r.gateway_environment_id,r.role,r.secret_id,r.key_id,r.thumbprint,r.version,r.revision)
          is not distinct from (old.environment_id,old.role,old.secret_id,old.key_id,old.thumbprint,old.version,old.revision))
    then raise exception 'immutable_identity' using errcode='23514'; end if;
    return old;
  end if;
  if exists(select from amux.app_api_identity_retirements r where r.reservation_id=new.reservation_id
    or r.secret_id=new.secret_id or r.thumbprint=new.thumbprint
    or (r.gateway_environment_id=new.environment_id and r.key_id=new.key_id)
    or r.ciphertext_digest=(select sha256(convert_to(ciphertext,'UTF8')) from amux.app_secrets where id=new.secret_id))
  then raise exception 'retired_identity' using errcode='23514'; end if;
  return new;
end $$;
drop trigger guard_environment_identity on amux.app_api_environment_identities;
create trigger guard_environment_identity before insert or update on amux.app_api_environment_identities
  for each row execute function amux.guard_app_api_environment_identity();
create trigger retire_environment_identity before insert or delete on amux.app_api_environment_identities
  for each row execute function amux.api_retirement_guard();

-- B1 has already locked this app and advanced generation. Capture the reason
-- and suspend only live, bound secrets, atomically with the operation insert.
create or replace function amux.guard_api_uninstall() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare i amux.app_api_environment_identities; stamp timestamptz:=clock_timestamp(); fingerprint bytea;
begin
  for i in select * from amux.app_api_environment_identities where app_id=new.app_id
    and app_environment_id=new.environment_id order by environment_id,role for update loop
    if i.state<>'waiting_deploy' or not exists(select from amux.app_environments
      where id=new.environment_id and binding_revision=new.binding_revision and generation=new.generation)
      or (amux.app_api_environment_identity(i.environment_id,i.app_id,i.app_environment_id,i.role)).reservation_id
        is distinct from i.reservation_id
    then raise exception 'api_withdrawal_required' using errcode='55000'; end if;
    -- The B1 worker takes only four jobs per poll. A missing ACK must
    -- never consume one of those slots. The last ACK releases this hold.
    new.activation_retry_at:='infinity'::timestamptz;
    fingerprint:=null;
    if i.role='caller' then
      update amux.app_secrets set revoked_at=stamp
        where (id,app_id,app_environment_id,kind,credential_revision)=(i.secret_id,i.app_id,i.app_environment_id,i.secret_kind,i.revision)
          and revoked_at is null and encryption_version=2
        returning sha256(convert_to(ciphertext,'UTF8')) into fingerprint;
      if not found then raise exception 'api_withdrawal_required' using errcode='55000'; end if;
    end if;
    insert into amux.app_api_identity_retirements(reservation_id,operation_id,app_id,app_environment_id,
      gateway_environment_id,role,generation,binding_revision,revision,version,secret_id,ciphertext_digest,key_id,thumbprint,suspended_at)
    values(i.reservation_id,new.id,i.app_id,i.app_environment_id,i.environment_id,i.role,new.generation,
      new.binding_revision,i.revision,i.version,i.secret_id,fingerprint,i.key_id,i.thumbprint,stamp);
  end loop;
  if exists(select from amux.app_secrets where app_id=new.app_id and app_environment_id=new.environment_id
    and starts_with(kind,'app_api_caller:') and revoked_at is null)
    then raise exception 'api_withdrawal_required' using errcode='55000'; end if;
  return new;
end $$;

-- Service observers must independently observe removal before echoing this
-- exact proof. Request IDs are unique per withdrawal, including across gateways.
create function amux.app_api_withdrawal_challenges(op uuid) returns jsonb
language sql security definer set search_path=pg_catalog as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'operationId',r.operation_id,'requestId',r.request_id,'appId',r.app_id,
    'appEnvironmentId',r.app_environment_id,'gatewayEnvironmentId',r.gateway_environment_id,
    'reservationId',r.reservation_id,'role',r.role,'generation',r.generation::text,
    'bindingRevision',r.binding_revision::text,'revision',r.revision,'version',r.version,
    'secretId',r.secret_id,'keyId',r.key_id,'thumbprint',r.thumbprint)
    order by r.gateway_environment_id,r.role),'[]'::jsonb)
  from amux.app_api_identity_retirements r
    join amux.app_environment_operations o on o.id=r.operation_id
    join amux.app_environments e on e.id=r.app_environment_id
    join amux.app_api_environment_identities i on i.reservation_id=r.reservation_id
  where r.operation_id=op and r.retired_at is null and o.finished_at is null and o.kind='undeploy'
    and (e.app_id,e.generation,e.binding_revision)=(r.app_id,r.generation,r.binding_revision)
    and (o.app_id,o.environment_id,o.generation,o.binding_revision)=(r.app_id,e.id,r.generation,r.binding_revision)
    and (i.version,i.revision,i.state)=(r.version,r.revision,'waiting_deploy')
$$;

create function amux.app_api_confirm_withdrawal(proof jsonb) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
declare r amux.app_api_identity_retirements;
begin
  select * into r from amux.app_api_identity_retirements
    where request_id=(proof->>'requestId')::uuid and retired_at is null;
  if not found then return false; end if;
  perform amux.lock_environment_snapshots(array[r.app_id],array[r.app_environment_id]);
  perform from amux.app_environment_operations where id=r.operation_id and finished_at is null for update;
  if not found or not exists(select from jsonb_array_elements(amux.app_api_withdrawal_challenges(r.operation_id))
    where value=proof) then return false; end if;
  update amux.app_api_identity_retirements set acknowledged_at=clock_timestamp()
    where request_id=r.request_id and retired_at is null and acknowledged_at is null;
  if found then
    -- Every first ACK must version the shared operation, even for a partial
    -- set. REPEATABLE READ then rejects a stale snapshot with 40001.
    update amux.app_environment_operations set activation_retry_at=case
      when exists(select from amux.app_api_identity_retirements where operation_id=r.operation_id
        and acknowledged_at is null) then 'infinity'::timestamptz else null end
      where id=r.operation_id;
  end if;
  return true;
exception when invalid_text_representation or sqlstate 'PT404' then return false;
end $$;

-- Pending operations can still be enumerated. Claim and every cleanup step
-- must see all ACKs. Never accept a partially staged or pre-migration operation.
create function amux.check_api_withdrawal() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from amux.app_api_identity_retirements where operation_id=new.id
      and (acknowledged_at is null or retired_at is not null))
    or exists(select from amux.app_api_environment_identities i where i.app_id=new.app_id
      and i.app_environment_id=new.environment_id and not exists(
        select from amux.app_api_identity_retirements r where r.operation_id=new.id
          and r.reservation_id=i.reservation_id and r.version=i.version and r.revision=i.revision
          and r.generation=new.generation and r.binding_revision=new.binding_revision))
  then raise exception 'api_withdrawal_required' using errcode='55000'; end if;
  return new;
end $$;
create trigger api_await_withdrawal before update of snapshot,state,lease_until on amux.app_environment_operations
  for each row when (new.kind='undeploy' and old.finished_at is null)
  execute function amux.check_api_withdrawal();

-- Runs in the B1 finish transaction before suspend_environment_identities.
-- A stale reference, incomplete checkpoint or later B1 error rolls back all releases.
create function amux.finalize_api_withdrawal() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare r amux.app_api_identity_retirements; released boolean:=false;
begin
  for r in select * from amux.app_api_identity_retirements where operation_id=new.id
    order by gateway_environment_id,role for update loop
    delete from amux.app_api_environment_identities where reservation_id=r.reservation_id;
    if not found then raise exception 'api_withdrawal_required' using errcode='55000'; end if;
    if r.secret_id is not null then
      delete from amux.app_secrets where (id,app_id,app_environment_id,credential_revision,revoked_at)=
        (r.secret_id,r.app_id,r.app_environment_id,r.revision,r.suspended_at)
        and kind='app_api_caller:'||r.gateway_environment_id||':'||r.app_id||':v1'
        and sha256(convert_to(ciphertext,'UTF8'))=r.ciphertext_digest;
      if not found then raise exception 'api_withdrawal_required' using errcode='55000'; end if;
    end if;
    update amux.app_api_identity_retirements set retired_at=clock_timestamp() where reservation_id=r.reservation_id;
    released:=true;
  end loop;
  if released then perform amux.bump_environment_bindings(array[new.app_id],new.environment_id); end if;
  return new;
end $$;
create trigger api_finalize_withdrawal after update of state on amux.app_environment_operations
  for each row when (new.kind='undeploy' and new.state='succeeded' and old.state<>'succeeded')
  execute function amux.finalize_api_withdrawal();

revoke all on function amux.api_retirement_guard(),amux.check_api_withdrawal(),amux.finalize_api_withdrawal(),
  amux.app_api_issue_environment_caller(uuid,uuid,uuid,bigint,uuid,uuid,text),
  amux.app_api_withdrawal_challenges(uuid),amux.app_api_confirm_withdrawal(jsonb)
  from public,anon,authenticated,service_role;
grant execute on function amux.app_api_issue_environment_caller(uuid,uuid,uuid,bigint,uuid,uuid,text),
  amux.app_api_withdrawal_challenges(uuid),amux.app_api_confirm_withdrawal(jsonb) to service_role;
