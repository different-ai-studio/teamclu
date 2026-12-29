-- Publisher startup permanently assigns the environment to the Stage 1 protocol.
-- Existing foundation RPC signatures keep their behavior in unassigned environments.
alter table amux.app_api_environments add column stage_one_publisher_managed boolean not null default false;
alter table amux.app_api_jobs
  add column stage_one_publisher_owned boolean not null default false,
  add column publisher_snapshot_hash text check (publisher_snapshot_hash ~ '^[a-f0-9]{64}$'),
  add column publisher_prepared_lease uuid,
  add column publisher_read_lease uuid,
  add column publisher_source_hash bytea check (octet_length(publisher_source_hash)=32),
  add column publisher_ack_lease_fingerprint bytea check (octet_length(publisher_ack_lease_fingerprint)=32),
  add column publisher_retry_at timestamptz,
  add column publisher_failure_count integer not null default 0 check (publisher_failure_count between 0 and 30);
alter table amux.app_api_audit_events
  add column publisher_instance text check (publisher_instance ~ '^[A-Za-z0-9._-]{1,200}$');

create or replace function amux.app_api_claim(p_environment_id uuid,p_owner text,p_lease_seconds integer)
returns setof amux.app_api_jobs language plpgsql security definer set search_path=pg_catalog,amux as $$
declare e amux.app_api_environments;
begin
  if p_lease_seconds is null or p_lease_seconds not between 1 and 300 or p_owner is null or length(p_owner) not between 1 and 200 then
    raise exception 'invalid lease';
  end if;
  select * into e from amux.app_api_environments where id=p_environment_id for update;
  if e.stage_one_publisher_managed then return; end if;
  return query update amux.app_api_jobs set state='running',lease_token=gen_random_uuid(),lease_owner=p_owner,
    lease_until=clock_timestamp()+make_interval(secs=>p_lease_seconds)
  where environment_id=e.id and generation=e.generation
    and (state='queued' or (state='running' and lease_until<=clock_timestamp())) returning *;
end $$;

create or replace function amux.app_api_lease_valid(p_environment_id uuid,p_job_id uuid,p_generation bigint,p_lease_token uuid)
returns boolean language sql security definer set search_path=pg_catalog,amux as $$
  select exists (
    select 1 from amux.app_api_jobs j join amux.app_api_environments e on e.id=j.environment_id
    where e.id=p_environment_id and j.id=p_job_id and e.generation=p_generation and j.generation=p_generation
      and not e.stage_one_publisher_managed
      and j.state='running' and j.lease_token=p_lease_token and j.lease_until>clock_timestamp()
  );
$$;

create or replace function amux.app_api_renew(p_environment_id uuid,p_job_id uuid,p_generation bigint,p_lease_token uuid,p_lease_seconds integer)
returns boolean language plpgsql security definer set search_path=pg_catalog,amux as $$
declare managed boolean;
begin
  if p_lease_seconds is null or p_lease_seconds not between 1 and 300 then raise exception 'invalid lease'; end if;
  select stage_one_publisher_managed into managed from amux.app_api_environments where id=p_environment_id for update;
  if managed or not amux.app_api_lease_valid(p_environment_id,p_job_id,p_generation,p_lease_token) then return false; end if;
  update amux.app_api_jobs set lease_until=clock_timestamp()+make_interval(secs=>p_lease_seconds) where id=p_job_id;
  return true;
end $$;

create or replace function amux.app_api_finish(p_environment_id uuid,p_job_id uuid,p_generation bigint,p_lease_token uuid,p_success boolean,p_snapshot_hash text,p_error_code text)
returns boolean language plpgsql security definer set search_path=pg_catalog,amux as $$
declare j amux.app_api_jobs; managed boolean;
begin
  select stage_one_publisher_managed into managed from amux.app_api_environments where id=p_environment_id for update;
  if managed then return false; end if;
  select * into j from amux.app_api_jobs where id=p_job_id and environment_id=p_environment_id for update;
  if not amux.app_api_lease_valid(p_environment_id,p_job_id,p_generation,p_lease_token) then return false; end if;
  if p_success is null or (p_success and (p_snapshot_hash is null or p_snapshot_hash !~ '^[a-f0-9]{64}$' or p_error_code is not null))
    or (not p_success and (p_snapshot_hash is not null or p_error_code is null or p_error_code !~ '^[A-Z][A-Z0-9_]{0,63}$')) then
    raise exception 'invalid completion';
  end if;
  if p_success then
    insert into amux.app_api_gateway_releases(environment_id,job_id,generation,snapshot_hash,publisher_instance)
      values(p_environment_id,j.id,j.generation,p_snapshot_hash,j.lease_owner);
    update amux.app_api_environments set applied_generation=p_generation where id=p_environment_id;
  end if;
  update amux.app_api_jobs set state=case when p_success then 'succeeded' else 'failed' end,error_code=p_error_code,
    lease_token=null,lease_owner=null,lease_until=null where id=j.id;
  insert into amux.app_api_audit_events(environment_id,app_id,team_id,event_code,generation)
    values(p_environment_id,j.app_id,j.team_id,case when p_success then 'JOB_SUCCEEDED' else 'JOB_FAILED' end,p_generation);
  return true;
end $$;

-- Internal validation helper. Mutating RPCs serialize on the environment row
-- before checking the lease and its current generation.
create function amux.app_api_stage_one_publisher_is_current(p_environment_id uuid,p_job_id uuid,p_generation bigint,p_lease_token uuid)
returns boolean language sql security definer set search_path=pg_catalog,amux as $$
  select exists (
    select 1 from amux.app_api_jobs j join amux.app_api_environments e on e.id=j.environment_id
    where e.id=p_environment_id and e.generation=p_generation and e.stage_one_publisher_managed
      and j.id=p_job_id and j.generation=p_generation and j.stage_one_publisher_owned
      and j.state='running' and j.lease_token=p_lease_token and j.lease_until>clock_timestamp()
  );
$$;

-- This single statement produces both the credential rows to return and the
-- exact readiness inputs used for private source proof validation.
create function amux.app_api_stage_one_publisher_source(p_environment_id uuid,p_generation bigint)
returns jsonb language sql stable security definer set search_path=pg_catalog,amux as $$
  -- Lifecycle and route edits serialize on the environment. Non-locking App
  -- reads here avoid reversing their App-before-environment lock order. All
  -- grants, live deploy receipts and exact secret rows use one MVCC snapshot.
  with eligible_targets as (
    select r.id,r.team_id,r.target_app_id,b.fc_endpoint,r.method,r.path,k.key_id,k.public_key_pem,k.revision
    from amux.app_api_stage_one_routes r
    join amux.apps b on b.id=r.target_app_id and b.team_id=r.team_id
    join amux.app_api_signing_keys k on k.environment_id=r.environment_id and k.app_id=b.id and k.team_id=b.team_id
    where r.environment_id=p_environment_id and r.enabled and r.desired_generation<=p_generation
      and b.fc_status='live' and nullif(btrim(b.fc_endpoint),'') is not null and nullif(btrim(b.deployed_revision),'') is not null
      and k.deployed_app_revision=b.deployed_revision and k.revision=1 and k.deployed_revision=k.revision
      and k.key_id=b.id::text||'-v1' and length(k.public_key_pem)<=4096
  ), grants as (
    select tgt.id as route_id, c.id, c.environment_id, c.team_id, c.app_id, c.username, c.credential_revision, c.secret_kind,
      case when length(s.ciphertext)<=1500 then s.ciphertext else '' end as ciphertext
    from eligible_targets tgt
    join amux.app_api_stage_one_route_callers g on g.route_id=tgt.id and g.team_id=tgt.team_id
    join amux.apps a on a.id=g.caller_app_id and a.team_id=g.team_id
    join amux.app_api_callers c on c.environment_id=p_environment_id and c.app_id=a.id and c.team_id=a.team_id
    join amux.app_secrets s on s.app_id=a.id and s.kind=c.secret_kind
    where a.fc_status='live' and nullif(btrim(a.fc_endpoint),'') is not null and nullif(btrim(a.deployed_revision),'') is not null
      and c.deployed_app_revision=a.deployed_revision and c.credential_revision=1 and c.deployed_revision=c.credential_revision
      and c.secret_kind='app_api_caller:'||p_environment_id::text||':'||a.id::text||':v1'
  )
  select jsonb_build_object(
    'routes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'teamId',t.team_id,'targetAppId',t.target_app_id,'fcEndpoint',t.fc_endpoint,'method',t.method,'path',t.path,
        'keyId',t.key_id,'publicKeyPem',t.public_key_pem,'keyRevision',t.revision,'callerAppIds',g.callers
      ) order by t.team_id,t.target_app_id,t.method,t.path)
      from eligible_targets t
      join (select route_id,jsonb_agg(app_id order by app_id) callers from grants group by route_id) g on g.route_id=t.id
    ),'[]'::jsonb),
    'callers', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id',g.id,'environmentId',g.environment_id,'teamId',g.team_id,'appId',g.app_id,'username',g.username,
        'credentialRevision',g.credential_revision,'secretKind',g.secret_kind,'ciphertext',g.ciphertext
      ) order by g.app_id)
      from (select distinct on (app_id) * from grants order by app_id,route_id) g
    ),'[]'::jsonb)
  );
$$;

create function amux.app_api_stage_one_publisher_source_matches(p_environment_id uuid,p_generation bigint,p_expected bytea)
returns boolean language sql stable security definer set search_path=pg_catalog,amux as $$
  select p_expected=sha256(convert_to(amux.app_api_stage_one_publisher_source(p_environment_id,p_generation)::text,'UTF8'));
$$;

create function amux.app_api_stage_one_publisher_claim(p_environment_id uuid,p_owner text,p_lease_seconds integer)
returns setof amux.app_api_jobs language plpgsql security definer set search_path=pg_catalog,amux as $$
declare e amux.app_api_environments; previous amux.app_api_jobs;
begin
  if p_lease_seconds is null or p_lease_seconds not between 1 and 300 or p_owner is null or p_owner !~ '^[A-Za-z0-9._-]{1,200}$' then
    raise exception 'invalid publication lease';
  end if;
  select * into e from amux.app_api_environments where id=p_environment_id for update;
  if not found then return; end if;
  if not e.stage_one_publisher_managed then
    update amux.app_api_environments set stage_one_publisher_managed=true where id=e.id;
  end if;
  select * into previous from amux.app_api_jobs where environment_id=e.id and generation=e.generation;
  if (previous.state='succeeded' and not previous.stage_one_publisher_owned)
    or (previous.publisher_source_hash is not null and not amux.app_api_stage_one_publisher_source_matches(e.id,e.generation,previous.publisher_source_hash)) then
    -- A legacy release or changed inputs must reconcile through a higher
    -- generation. Keep the prior job and release as historical evidence.
    update amux.app_api_environments set generation=generation+1 where id=e.id returning * into e;
    update amux.app_api_jobs set state='superseded',lease_token=null,lease_owner=null,lease_until=null
      where id=previous.id and state in ('queued','running');
    insert into amux.app_api_jobs(environment_id,team_id,app_id,generation) values(e.id,previous.team_id,previous.app_id,e.generation);
    insert into amux.app_api_audit_events(environment_id,team_id,app_id,event_code,generation)
      values(e.id,previous.team_id,previous.app_id,'JOB_QUEUED',e.generation);
  end if;
  return query update amux.app_api_jobs j set state='running',lease_token=gen_random_uuid(),lease_owner=p_owner,
    lease_until=clock_timestamp()+make_interval(secs=>p_lease_seconds),stage_one_publisher_owned=true,
    publisher_prepared_lease=null,publisher_read_lease=null,publisher_retry_at=null,error_code=null
  where j.environment_id=e.id and j.generation=e.generation
    and (j.state='queued'
      or (j.state='running' and j.lease_until<=clock_timestamp())
      or (j.state='failed' and (not j.stage_one_publisher_owned or j.publisher_retry_at<=clock_timestamp()))
      or (j.state='succeeded' and j.stage_one_publisher_owned and exists (
        select 1 from amux.app_api_gateway_releases r where r.environment_id=e.id
        and r.generation=j.generation and r.job_id=j.id and r.publisher_instance<>p_owner
      )))
  returning j.*;
end $$;

create function amux.app_api_stage_one_publisher_snapshot(p_environment_id uuid,p_job_id uuid,p_generation bigint,p_lease_token uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux as $$
declare result jsonb; source_hash bytea;
begin
  perform 1 from amux.app_api_environments where id=p_environment_id for update;
  if not amux.app_api_stage_one_publisher_is_current(p_environment_id,p_job_id,p_generation,p_lease_token) then return null; end if;
  result:=amux.app_api_stage_one_publisher_source(p_environment_id,p_generation);
  source_hash:=sha256(convert_to(result::text,'UTF8'));
  if not amux.app_api_stage_one_publisher_is_current(p_environment_id,p_job_id,p_generation,p_lease_token) then return null; end if;
  update amux.app_api_jobs set publisher_source_hash=source_hash,publisher_read_lease=p_lease_token
    where id=p_job_id and (publisher_source_hash is null or publisher_source_hash=source_hash);
  if not found then return null; end if;
  return result;
end $$;

create function amux.app_api_stage_one_publisher_prepare(p_environment_id uuid,p_job_id uuid,p_generation bigint,p_lease_token uuid,p_snapshot_hash text)
returns boolean language plpgsql security definer set search_path=pg_catalog,amux as $$
declare source_hash bytea;
begin
  if p_snapshot_hash is null or p_snapshot_hash !~ '^[a-f0-9]{64}$' then raise exception 'invalid publication hash'; end if;
  perform 1 from amux.app_api_environments where id=p_environment_id for update;
  if not amux.app_api_stage_one_publisher_is_current(p_environment_id,p_job_id,p_generation,p_lease_token) then return false; end if;
  select publisher_source_hash into source_hash from amux.app_api_jobs
    where id=p_job_id and publisher_read_lease=p_lease_token
      and (publisher_snapshot_hash is null or publisher_snapshot_hash=p_snapshot_hash);
  if source_hash is null or not amux.app_api_stage_one_publisher_source_matches(p_environment_id,p_generation,source_hash) then return false; end if;
  if not amux.app_api_stage_one_publisher_is_current(p_environment_id,p_job_id,p_generation,p_lease_token) then return false; end if;
  update amux.app_api_jobs set publisher_snapshot_hash=p_snapshot_hash,publisher_prepared_lease=p_lease_token where id=p_job_id;
  return true;
end $$;

create function amux.app_api_stage_one_publisher_renew(p_environment_id uuid,p_job_id uuid,p_generation bigint,p_lease_token uuid,p_lease_seconds integer)
returns boolean language plpgsql security definer set search_path=pg_catalog,amux as $$
declare source_hash bytea;
begin
  if p_lease_seconds is null or p_lease_seconds not between 1 and 300 then raise exception 'invalid publication lease'; end if;
  perform 1 from amux.app_api_environments where id=p_environment_id for update;
  if not amux.app_api_stage_one_publisher_is_current(p_environment_id,p_job_id,p_generation,p_lease_token) then return false; end if;
  select publisher_source_hash into source_hash from amux.app_api_jobs where id=p_job_id;
  if source_hash is not null and not amux.app_api_stage_one_publisher_source_matches(p_environment_id,p_generation,source_hash) then return false; end if;
  if not amux.app_api_stage_one_publisher_is_current(p_environment_id,p_job_id,p_generation,p_lease_token) then return false; end if;
  update amux.app_api_jobs set lease_until=clock_timestamp()+make_interval(secs=>p_lease_seconds) where id=p_job_id;
  return true;
end $$;

create function amux.app_api_stage_one_publisher_finish(p_environment_id uuid,p_job_id uuid,p_generation bigint,p_lease_token uuid,p_success boolean,p_snapshot_hash text,p_error_code text)
returns boolean language plpgsql security definer set search_path=pg_catalog,amux as $$
declare j amux.app_api_jobs; failure_count integer; current_generation bigint; lease_fingerprint bytea;
begin
  if p_success is null or (p_success and (p_snapshot_hash is null or p_snapshot_hash !~ '^[a-f0-9]{64}$' or p_error_code is not null))
    or (not p_success and (p_snapshot_hash is not null or p_error_code is null or
      p_error_code not in ('PUBLISH_FAILED','SIGNING_KEY_UNAVAILABLE','SNAPSHOT_UNAVAILABLE'))) then
    raise exception 'invalid publication completion';
  end if;
  select generation into current_generation from amux.app_api_environments where id=p_environment_id for update;
  if current_generation is null or current_generation is distinct from p_generation then return false; end if;
  select * into j from amux.app_api_jobs where environment_id=p_environment_id and id=p_job_id and generation=p_generation;
  if not found or not j.stage_one_publisher_owned then return false; end if;
  lease_fingerprint:=sha256(convert_to(p_lease_token::text,'UTF8'));
  -- A committed ACK may have lost its HTTP response. Replay the success only
  -- for its exact lease/hash while this generation and ACK are still current.
  if j.state='succeeded' then
    return coalesce(p_success and j.publisher_ack_lease_fingerprint=lease_fingerprint and j.publisher_snapshot_hash=p_snapshot_hash
      and amux.app_api_stage_one_publisher_source_matches(p_environment_id,p_generation,j.publisher_source_hash),false);
  end if;
  if not amux.app_api_stage_one_publisher_is_current(p_environment_id,p_job_id,p_generation,p_lease_token) then return false; end if;

  if p_success then
    if j.publisher_prepared_lease is distinct from p_lease_token or j.publisher_snapshot_hash is distinct from p_snapshot_hash
      or j.publisher_source_hash is null or not amux.app_api_stage_one_publisher_source_matches(p_environment_id,p_generation,j.publisher_source_hash) then return false; end if;
    if not amux.app_api_stage_one_publisher_is_current(p_environment_id,p_job_id,p_generation,p_lease_token) then return false; end if;
    insert into amux.app_api_gateway_releases as r(environment_id,job_id,generation,snapshot_hash,publisher_instance)
      values(p_environment_id,j.id,j.generation,p_snapshot_hash,j.lease_owner)
      on conflict (environment_id,generation) do update set publisher_instance=excluded.publisher_instance,acknowledged_at=clock_timestamp()
      where r.job_id=excluded.job_id and r.snapshot_hash=excluded.snapshot_hash;
    if not found then return false; end if;
    update amux.app_api_environments set applied_generation=p_generation where id=p_environment_id;
    update amux.app_api_jobs set state='succeeded',publisher_failure_count=0,error_code=null,
      publisher_ack_lease_fingerprint=lease_fingerprint,
      lease_token=null,lease_owner=null,lease_until=null,publisher_prepared_lease=null,publisher_read_lease=null where id=j.id;
  else
    failure_count:=least(j.publisher_failure_count+1,30);
    update amux.app_api_jobs set state='failed',error_code=p_error_code,
      publisher_failure_count=failure_count,publisher_retry_at=clock_timestamp()+make_interval(secs=>least(1<<least(failure_count,6),60)),
      lease_token=null,lease_owner=null,lease_until=null,publisher_prepared_lease=null,publisher_read_lease=null where id=j.id;
  end if;
  insert into amux.app_api_audit_events(environment_id,app_id,team_id,event_code,generation,publisher_instance)
    values(p_environment_id,j.app_id,j.team_id,case when p_success then 'JOB_SUCCEEDED' else 'JOB_FAILED' end,p_generation,j.lease_owner);
  return true;
end $$;

do $$ declare f regprocedure; begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='amux' and p.proname like 'app_api_stage_one_publisher_%'
  loop
    execute format('revoke all on function %s from public,anon,authenticated,service_role',f);
  end loop;
  grant execute on function
    amux.app_api_stage_one_publisher_claim(uuid,text,integer),
    amux.app_api_stage_one_publisher_snapshot(uuid,uuid,bigint,uuid),
    amux.app_api_stage_one_publisher_prepare(uuid,uuid,bigint,uuid,text),
    amux.app_api_stage_one_publisher_renew(uuid,uuid,bigint,uuid,integer),
    amux.app_api_stage_one_publisher_finish(uuid,uuid,bigint,uuid,boolean,text,text)
  to service_role;
end $$;
