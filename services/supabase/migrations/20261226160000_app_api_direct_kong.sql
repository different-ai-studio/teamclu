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
