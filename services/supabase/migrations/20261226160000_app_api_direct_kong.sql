-- A timed-out Admin write can still complete after lease expiry. Never expire
-- this marker automatically. Recovery requires quiescing the writer and Kong.
alter table amux.app_api_environments
  add column direct_write_hash bytea,
  add column direct_write_started_at timestamptz,
  add constraint direct_write_pair check ((direct_write_hash is null) = (direct_write_started_at is null));

create function amux.app_api_stage_one_publisher_begin(
  p_environment_id uuid,p_job_id uuid,p_generation bigint,p_lease_token uuid,p_mutation uuid)
returns boolean language plpgsql strict security definer set search_path=pg_catalog,amux as $$
begin
  perform 1 from amux.app_api_environments where id=p_environment_id and direct_write_hash is null for update;
  if not found then return false; end if;
  if not amux.app_api_stage_one_publisher_renew(p_environment_id,p_job_id,p_generation,p_lease_token,60) then
    return false;
  end if;
  update amux.app_api_environments
    set direct_write_hash=sha256(convert_to(jsonb_build_array(p_job_id,p_generation,p_lease_token,p_mutation)::text,'UTF8')),
        direct_write_started_at=clock_timestamp()
    where id=p_environment_id;
  return found;
end $$;

create function amux.app_api_stage_one_publisher_end(
  p_environment_id uuid,p_job_id uuid,p_generation bigint,p_lease_token uuid,p_mutation uuid)
returns boolean language plpgsql strict security definer set search_path=pg_catalog,amux as $$
begin
  update amux.app_api_environments set direct_write_hash=null,direct_write_started_at=null
    where id=p_environment_id and direct_write_hash=
      sha256(convert_to(jsonb_build_array(p_job_id,p_generation,p_lease_token,p_mutation)::text,'UTF8'));
  return found;
end $$;

-- Even a no-op reconciliation must not acknowledge while a write is outstanding.
create function amux.app_api_stage_one_publisher_direct_claim(p_environment_id uuid,p_lease_seconds integer)
returns setof amux.app_api_jobs language plpgsql strict security definer set search_path=pg_catalog,amux as $$
begin
  perform 1 from amux.app_api_environments where id=p_environment_id and direct_write_hash is null for update;
  if not found then raise exception 'direct Kong writer unavailable'; end if;
  return query select * from amux.app_api_stage_one_publisher_claim(p_environment_id,'cloud-api-direct-v1',p_lease_seconds);
end $$;

revoke all on function amux.app_api_stage_one_publisher_begin(uuid,uuid,bigint,uuid,uuid),
  amux.app_api_stage_one_publisher_end(uuid,uuid,bigint,uuid,uuid),
  amux.app_api_stage_one_publisher_direct_claim(uuid,integer) from public,anon,authenticated;
grant execute on function amux.app_api_stage_one_publisher_begin(uuid,uuid,bigint,uuid,uuid),
  amux.app_api_stage_one_publisher_end(uuid,uuid,bigint,uuid,uuid),
  amux.app_api_stage_one_publisher_direct_claim(uuid,integer) to service_role;

-- Origin tokens apply to an entire target. A remaining route must not keep an
-- unconfirmed older ACL alive when another route has been withdrawn.
create function amux.app_api_stage_one_publisher_can_refresh(
  p_environment_id uuid,p_target_app_id uuid,p_caller_app_id uuid)
returns boolean language sql stable strict security definer set search_path=pg_catalog,amux as $$
  select exists (
    select 1
    from amux.app_api_environments e
    join amux.app_api_jobs j on j.environment_id=e.id and j.generation=e.generation
    join amux.app_api_gateway_releases r on r.environment_id=e.id and r.generation=e.generation
      and r.job_id=j.id and r.snapshot_hash=j.publisher_snapshot_hash
    cross join lateral (select amux.app_api_stage_one_publisher_source(e.id,e.generation) as payload) s
    where e.id=p_environment_id and e.generation=e.applied_generation and e.direct_write_hash is null
      and j.state='succeeded' and j.stage_one_publisher_owned and r.publisher_instance='cloud-api-direct-v1'
      and j.publisher_source_hash=sha256(convert_to(s.payload::text,'UTF8'))
      and exists (select from jsonb_array_elements(s.payload->'routes') t
        where t->>'targetAppId'=p_target_app_id::text and (t->'callerAppIds') ? p_caller_app_id::text)
  );
$$;
revoke all on function amux.app_api_stage_one_publisher_can_refresh(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function amux.app_api_stage_one_publisher_can_refresh(uuid,uuid,uuid) to service_role;

-- Capture verified deploy attempts separately from mutable preflight reservations.
-- No backfill from apps.deploy_attempt_id. A new gateway needs a real deployment.
alter table amux.app_api_signing_keys add column deployed_attempt_id uuid;
create function amux.app_api_bind_signing_receipt() returns trigger
language plpgsql security definer set search_path=pg_catalog,amux as $$
begin
  update amux.app_api_signing_keys
    set deployed_attempt_id=new.attempt_id, deployed_revision=null, deployed_app_revision=null
    where environment_id=new.environment_id and app_id=new.app_id and team_id=new.team_id
      and key_id=new.signing_key_id and revision=new.signing_key_revision;
  return new;
end $$;
revoke all on function amux.app_api_bind_signing_receipt() from public,anon,authenticated,service_role;
create trigger app_api_bind_signing_receipt after insert on amux.app_api_stage_one_deploy_receipts
  for each row when (new.signing_key_id is not null) execute function amux.app_api_bind_signing_receipt();

-- An actual undeploy/redeploy invalidates the old attempt, even if the build
-- revision is unchanged. The receipt insert above assigns a fresh attempt.
create trigger app_api_clear_signing_attempt before update of deployed_revision, deployed_app_revision
  on amux.app_api_signing_keys for each row
  when (new.deployed_attempt_id is not distinct from old.deployed_attempt_id)
  execute function amux.app_api_clear_caller_deploy_attempt();
