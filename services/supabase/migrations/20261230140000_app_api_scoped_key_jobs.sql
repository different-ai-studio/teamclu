-- A reservation is durable before the writer touches the external store.
-- Keep historical IDs across B1 purge, just like identity retirement records.
-- Only pending work matching the *current* snapshot can occupy a queue slot.
create table amux.app_api_scoped_key_jobs (
  id uuid primary key default gen_random_uuid(),
  gateway_environment_id uuid not null,
  team_id uuid not null,
  app_id uuid not null,
  app_environment_id uuid not null,
  reservation_id uuid not null unique,
  generation bigint not null,
  binding_revision bigint not null,
  key_id text not null unique default ('v2-'||gen_random_uuid()::text),
  lease uuid, lease_until timestamptz,
  retries bigint not null default 0,
  public_key_pem text,
  unique(gateway_environment_id,app_environment_id,generation,binding_revision),
  check((lease is null)=(lease_until is null))
);
create index app_api_scoped_pending_keys on amux.app_api_scoped_key_jobs(gateway_environment_id,retries,id)
  where public_key_pem is null;
alter table amux.app_api_scoped_key_jobs enable row level security;
revoke all on amux.app_api_scoped_key_jobs from public,anon,authenticated,service_role;

-- The inventory and the admitted candidate must agree. Neither alone is
-- sufficient. Registered keys are not invalidated by an ordinary redeploy.
create view amux.app_api_scoped_key_slots as
  select p.gateway_environment_id,a.team_id,e.app_id,e.id app_environment_id,e.generation,e.binding_revision
  from amux.app_api_scoped_placements p
    join amux.app_api_gateway_candidates using(app_id,app_environment_id,gateway_environment_id)
    join amux.app_environments e on e.id=p.app_environment_id and e.app_id=p.app_id
    join amux.apps a on a.id=e.app_id
    join amux.teams t on t.id=a.team_id and t.oid=a.org_id
    join amux.app_environment_migrations m on m.app_id=a.id and m.phase='active'
  where (a.multi_environment_enabled_at is not null or e.id=m.initial_environment_id)
    and e.lifecycle='active' and not e.frozen and not e.protected
    and not coalesce((select frozen from amux.app_environment_cutovers
      where app_id=a.id order by generation desc limit 1),false)
    and exists(select from amux.app_secret_mode where singleton and enabled)
    and not exists(select from amux.environment_gateway_dependencies where app_id=a.id)
    and not exists(select from amux.app_lifecycle_operations where app_id=a.id
      and kind in ('delete','undeploy') and status<>'succeeded')
    and not exists(select from amux.app_environment_operations where environment_id=e.id
      and kind='undeploy' and finished_at is null);
revoke all on amux.app_api_scoped_key_slots from public,anon,authenticated,service_role;

create function amux.app_api_scoped_job_json(j amux.app_api_scoped_key_jobs)
returns jsonb language sql stable strict set search_path=pg_catalog as $$
  select jsonb_build_object('jobId',j.id,'gatewayEnvironmentId',j.gateway_environment_id,
    'teamId',j.team_id,'appId',j.app_id,'appEnvironmentId',j.app_environment_id,
    'reservationId',j.reservation_id,'revision',1,'role','provider',
    'generation',j.generation::text,'keyId',j.key_id)
$$;
revoke all on function amux.app_api_scoped_job_json(amux.app_api_scoped_key_jobs)
  from public,anon,authenticated,service_role;

create function amux.app_api_reserve_scoped_key(
  p_gateway uuid,p_team uuid,p_app uuid,p_env uuid,p_reservation uuid,p_revision integer,
  p_generation bigint,p_binding_revision bigint
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare s amux.app_api_scoped_key_slots; j amux.app_api_scoped_key_jobs; rid uuid;
begin
  perform amux.lock_environment_snapshots(array[p_app],array[p_env]);
  select * into s from amux.app_api_scoped_key_slots
    where (gateway_environment_id,team_id,app_id,app_environment_id)=(p_gateway,p_team,p_app,p_env);
  if not found or p_revision is distinct from 1 or p_reservation is null
    or (s.generation,s.binding_revision) is distinct from (p_generation,p_binding_revision)
    or exists(select from amux.app_api_identity_retirements where reservation_id=p_reservation)
    or exists(select from amux.app_api_enrollments where reservation_id=p_reservation)
  then raise exception 'invalid_key_scope' using errcode='PT409'; end if;

  select reservation_id into rid from amux.app_api_environment_identities
    where (environment_id,app_id,app_environment_id,role)=(p_gateway,p_app,p_env,'provider');
  if rid is null then
    insert into amux.app_api_scoped_key_jobs(gateway_environment_id,team_id,app_id,app_environment_id,
      reservation_id,generation,binding_revision)
    values(p_gateway,p_team,p_app,p_env,p_reservation,s.generation,s.binding_revision)
    on conflict do nothing;
  end if;
  select * into j from amux.app_api_scoped_key_jobs
    where (gateway_environment_id,team_id,app_id,app_environment_id,reservation_id)
      =(p_gateway,p_team,p_app,p_env,p_reservation)
    and ((rid is null and public_key_pem is null and (generation,binding_revision)=(s.generation,s.binding_revision)
           and not exists(select from amux.app_api_environment_identities where reservation_id=p_reservation))
      or (rid=p_reservation and public_key_pem is not null
        and (amux.app_api_environment_identity(p_gateway,p_app,p_env,'provider')).reservation_id=rid));
  if not found then raise exception 'key_reservation_conflict' using errcode='PT409'; end if;
  return amux.app_api_scoped_job_json(j);
end $$;

-- Existing 4B.2 test/compatibility staging may never mint a v2 key or
-- preempt a slot once it has been assigned to the scoped writer.
create function amux.guard_scoped_provider_job() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if starts_with(new.key_id,'v2-') or exists(select from amux.app_api_scoped_key_jobs
      where (gateway_environment_id,app_environment_id)=(new.environment_id,new.app_environment_id)) then
    if not exists(select from amux.app_api_scoped_key_jobs
      where (gateway_environment_id,app_id,app_environment_id,reservation_id,key_id)
        =(new.environment_id,new.app_id,new.app_environment_id,new.reservation_id,new.key_id)
        and public_key_pem is not null and lease is not null)
    then raise exception 'scoped_key_required' using errcode='PT409'; end if;
  end if;
  return new;
end $$;
create trigger require_scoped_provider_job before insert on amux.app_api_environment_identities
  for each row when (new.role='provider') execute function amux.guard_scoped_provider_job();
revoke all on function amux.guard_scoped_provider_job() from public,anon,authenticated,service_role;

create function app_api_writer.app_api_scoped_key_claim(p_worker_id text,p_lease_seconds integer)
returns jsonb language plpgsql strict security definer set search_path=pg_catalog as $$
declare j amux.app_api_scoped_key_jobs;
begin
  if length(btrim(p_worker_id)) not between 1 and 128 or p_lease_seconds not between 1 and 300
    then return null; end if;
  select q.* into j from amux.app_api_scoped_key_jobs q
    join amux.app_api_scoped_key_slots using(gateway_environment_id,team_id,app_id,app_environment_id,generation,binding_revision)
    join amux.app_api_writer_scope w on w.environment_id=q.gateway_environment_id and w.login=session_user
    where q.public_key_pem is null and (q.lease_until is null or q.lease_until<=clock_timestamp())
    order by q.retries,q.id limit 1 for update of q skip locked;
  if not found then return null; end if;
  update amux.app_api_scoped_key_jobs set lease=gen_random_uuid(),
    lease_until=clock_timestamp()+make_interval(secs=>p_lease_seconds),retries=retries+1
    where id=j.id returning * into j;
  return amux.app_api_scoped_job_json(j)||jsonb_build_object('version',2,'lease',j.lease);
end $$;

-- Look up the lock targets without taking a job lock, then follow B1 order.
create function amux.app_api_lock_scoped_job(p_job uuid,p_lease uuid)
returns amux.app_api_scoped_key_jobs language plpgsql strict set search_path=pg_catalog as $$
declare j amux.app_api_scoped_key_jobs;
begin
  select q.* into j from amux.app_api_scoped_key_jobs q
    join amux.app_api_writer_scope w on w.environment_id=q.gateway_environment_id and w.login=session_user
    where q.id=p_job and q.lease=p_lease and q.lease_until>clock_timestamp();
  if not found then return null; end if;
  perform amux.lock_environment_snapshots(array[j.app_id],array[j.app_environment_id]);
  select q.* into j from amux.app_api_scoped_key_jobs q
    join amux.app_api_scoped_key_slots using(gateway_environment_id,team_id,app_id,app_environment_id,generation,binding_revision)
    join amux.app_api_writer_scope w on w.environment_id=q.gateway_environment_id and w.login=session_user
    where q.id=p_job and q.lease=p_lease and q.public_key_pem is null for update of q for share of w;
  if not found or j.lease_until<=clock_timestamp() then return null; end if;
  return j;
exception when sqlstate 'PT404' then return null;
end $$;

-- The writer wrapper sets the public PEM in this same transaction. The
-- identity INSERT runs all existing lifecycle, namespace and retirement guards.
create function amux.app_api_finish_scoped_key(job_id uuid,lease uuid,thumbprint text)
returns uuid language plpgsql strict set search_path=pg_catalog as $$
declare j amux.app_api_scoped_key_jobs;
begin
  select q.* into j from amux.app_api_scoped_key_jobs q
    where q.id=$1 and q.lease=$2 and q.lease_until>clock_timestamp() and q.public_key_pem is not null;
  if not found then raise exception 'expired_key_lease' using errcode='PT409'; end if;
  insert into amux.app_api_environment_identities(environment_id,app_id,app_environment_id,
    role,reservation_id,key_id,thumbprint)
  values(j.gateway_environment_id,j.app_id,j.app_environment_id,'provider',j.reservation_id,j.key_id,$3);
  update amux.app_api_scoped_key_jobs q set lease=null,lease_until=null where q.id=j.id;
  return j.reservation_id;
end $$;

create function app_api_writer.app_api_scoped_key_complete(p_job_id uuid,p_lease uuid,p_public_key_pem text,p_thumbprint text)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare j amux.app_api_scoped_key_jobs; body text; der bytea; modulus text; jwk text;
begin
  -- The writer emits canonical 3072-bit RSA SPKI (e=65537), 8x64 + 52 base64 characters.
  -- Verify this exact encoding before committing an immutable provider. FC independently
  -- imports the SPKI and verifies the thumbprint again before deployment.
  if p_thumbprint is null or p_thumbprint !~ '^[A-Za-z0-9_-]{43}$' or p_public_key_pem is null
    or length(p_public_key_pem)<>625
    or p_public_key_pem !~ E'^-----BEGIN PUBLIC KEY-----\n([A-Za-z0-9+/]{64}\n){8}[A-Za-z0-9+/]{51}=\n-----END PUBLIC KEY-----\n$'
  then return false; end if;
  -- DER = fixed AlgorithmIdentifier and RSA INTEGER header (including the
  -- sign octet), 384 unsigned modulus octets, INTEGER 65537. Check base64
  -- round-trip too, since the decoder accepts nonzero unused padding bits.
  body:=replace(substring(p_public_key_pem from 28 for 572),E'\n','');
  der:=decode(body,'base64');
  if replace(encode(der,'base64'),E'\n','')<>body
    or substring(der from 1 for 33)<>decode('308201a2300d06092a864886f70d01010105000382018f003082018a0282018100','hex')
    or get_byte(der,33)<128 or get_byte(der,416)%2=0
    or substring(der from 418)<>decode('0203010001','hex')
  then return false; end if;
  -- RFC 7638 canonical members and unpadded base64url, without JSON whitespace.
  modulus:=translate(encode(substring(der from 34 for 384),'base64'),E'+/=\n','-_');
  jwk:='{"e":"AQAB","kty":"RSA","n":"'||modulus||'"}';
  if translate(encode(sha256(convert_to(jwk,'UTF8')),'base64'),'+/=','-_')<>p_thumbprint
    then return false; end if;
  j:=amux.app_api_lock_scoped_job(p_job_id,p_lease);
  if j.id is null then return false; end if;
  update amux.app_api_scoped_key_jobs set public_key_pem=p_public_key_pem where id=j.id;
  return amux.app_api_finish_scoped_key(j.id,j.lease,p_thumbprint)=j.reservation_id;
exception when check_violation or unique_violation or sqlstate 'PT409' then return false;
end $$;

create function app_api_writer.app_api_scoped_key_fail(p_job_id uuid,p_lease uuid,p_code text)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare j amux.app_api_scoped_key_jobs;
begin
  if p_code is null or p_code not in ('KEY_CONFLICT','KEY_CAPACITY','KEY_WRITE_FAILED','KEY_UNPROVEN')
    then return false; end if;
  j:=amux.app_api_lock_scoped_job(p_job_id,p_lease);
  if j.id is null then return false; end if;
  update amux.app_api_scoped_key_jobs set lease=null,lease_until=null where id=j.id;
  return true;
end $$;

create function amux.app_api_scoped_public_key(p_gateway uuid,p_app uuid,p_env uuid)
returns jsonb language sql stable strict security definer set search_path=pg_catalog as $$
  select jsonb_build_object('keyId',q.key_id,'reservationId',q.reservation_id,
    'publicKeyPem',q.public_key_pem,'thumbprint',i.thumbprint)
  from amux.app_api_scoped_key_jobs q
    join amux.app_api_scoped_key_slots using(gateway_environment_id,team_id,app_id,app_environment_id)
    join amux.app_api_environment_identities i on i.reservation_id=q.reservation_id and i.key_id=q.key_id
  where (q.gateway_environment_id,q.app_id,q.app_environment_id)=(p_gateway,p_app,p_env)
    and q.public_key_pem is not null
    and (amux.app_api_environment_identity(p_gateway,p_app,p_env,'provider')).reservation_id=i.reservation_id
$$;

-- Provision writer logins and their EXECUTE grants out of band as for v1.
revoke all on function amux.app_api_lock_scoped_job(uuid,uuid),amux.app_api_finish_scoped_key(uuid,uuid,text),
  app_api_writer.app_api_scoped_key_claim(text,integer),
  app_api_writer.app_api_scoped_key_complete(uuid,uuid,text,text),
  app_api_writer.app_api_scoped_key_fail(uuid,uuid,text),
  amux.app_api_reserve_scoped_key(uuid,uuid,uuid,uuid,uuid,integer,bigint,bigint),
  amux.app_api_scoped_public_key(uuid,uuid,uuid)
  from public,anon,authenticated,service_role;
grant execute on function amux.app_api_reserve_scoped_key(uuid,uuid,uuid,uuid,uuid,integer,bigint,bigint),
  amux.app_api_scoped_public_key(uuid,uuid,uuid) to service_role;
