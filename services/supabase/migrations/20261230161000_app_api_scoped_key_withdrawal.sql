-- FC requests removal only after observing zero references. The writer
-- records Secret absence only. The controller still owns proxy/mount ACKs.
alter table amux.app_api_scoped_withdrawals
  add column writer_lease uuid,
  add column writer_lease_until timestamptz,
  add column writer_resource_version text,
  add column writer_thumbprint text;

-- FC can reissue a request after a gateway publication changes. A delayed
-- receipt must never become valid again under the new handoff.
create function amux.app_api_reset_withdrawal_lease() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  new.writer_lease:=null;
  new.writer_lease_until:=null;
  return new;
end $$;
revoke all on function amux.app_api_reset_withdrawal_lease() from public,anon,authenticated,service_role;
create trigger reset_withdrawal_lease before update of removal_requested_at,removal_generation,removal_hash
  on amux.app_api_scoped_withdrawals for each row
  when ((old.removal_requested_at,old.removal_generation,old.removal_hash) is distinct from
        (new.removal_requested_at,new.removal_generation,new.removal_hash))
  execute function amux.app_api_reset_withdrawal_lease();

-- Called after reading the Secret RV, before each append CAS. A withdrawal
-- advances the RV even on absence, fencing writes already past this check.
create function app_api_writer.app_api_scoped_key_can_append(job uuid,token uuid)
returns boolean language sql security definer set search_path=pg_catalog as $$
  select exists(select from amux.app_api_scoped_key_jobs j
    join amux.app_api_scoped_key_slots using(gateway_environment_id,team_id,app_id,app_environment_id,generation,binding_revision)
    join amux.app_api_writer_scope s on s.environment_id=j.gateway_environment_id and s.login=session_user
    where j.id=job and j.lease=token and j.lease_until>clock_timestamp() and j.public_key_pem is null
      and not exists(select from amux.app_api_scoped_withdrawals w where w.job_id=j.id))
$$;

create view amux.app_api_scoped_writer_removals as
  select w.* from amux.app_api_scoped_withdrawals w
    join amux.app_api_writer_scope s on s.environment_id=w.gateway_environment_id and s.login=session_user
    -- The proof view also fences the current undeploy, app generation and binding.
    join amux.app_api_withdrawal_proofs p on p.request_id=w.request_id and p.published_at is not null
      and p.proof->>'removalRequestedAt' is not null
      and p.proof->>'gatewayGeneration'=w.removal_generation::text
      and p.proof->>'snapshotHash'=w.removal_hash
    join amux.app_api_scoped_key_jobs j on j.id=w.job_id
      and (j.gateway_environment_id,j.team_id,j.app_id,j.app_environment_id,j.reservation_id,j.key_id)
        =(w.gateway_environment_id,w.team_id,w.app_id,w.app_environment_id,w.reservation_id,w.key_id)
      and (j.public_key_pem is null)=(w.thumbprint is null)
  where w.removal_requested_at is not null and w.removed_at is null and w.acknowledged_at is null
    and w.role='provider' and starts_with(w.key_id,'v2-');
revoke all on amux.app_api_scoped_writer_removals from public,anon,authenticated,service_role;

create function app_api_writer.app_api_scoped_key_withdraw_claim(worker text,seconds integer)
returns jsonb language plpgsql strict security definer set search_path=pg_catalog as $$
declare r amux.app_api_scoped_withdrawals;
begin
  if length(btrim(worker)) not between 1 and 128 or seconds not between 1 and 300 then return null; end if;
  select w.* into r from amux.app_api_scoped_withdrawals w
    join amux.app_api_scoped_writer_removals v using(request_id)
    where w.writer_lease_until is null or w.writer_lease_until<=clock_timestamp()
    order by w.writer_lease_until nulls first,w.removal_requested_at,w.request_id
    limit 1 for update of w skip locked;
  if not found then return null; end if;
  update amux.app_api_scoped_withdrawals set writer_lease=gen_random_uuid(),
    writer_lease_until=clock_timestamp()+make_interval(secs=>seconds)
    where request_id=r.request_id returning * into r;
  return jsonb_build_object('version',2,'gatewayEnvironmentId',r.gateway_environment_id,
    'operationId',r.operation_id,'requestId',r.request_id,'jobId',r.job_id,'lease',r.writer_lease,
    'reservationId',r.reservation_id,'keyId',r.key_id,'thumbprint',r.thumbprint);
end $$;

create function app_api_writer.app_api_scoped_key_can_withdraw(
  job uuid,token uuid,op uuid,req uuid,reservation uuid,kid text,fingerprint text)
returns boolean language sql security definer set search_path=pg_catalog as $$
  select exists(select from amux.app_api_scoped_writer_removals r
    where (r.job_id,r.writer_lease,r.operation_id,r.request_id,r.reservation_id,r.key_id)
      =(job,token,op,req,reservation,kid)
      and r.thumbprint is not distinct from fingerprint and r.writer_lease_until>clock_timestamp())
$$;

create function app_api_writer.app_api_scoped_key_withdraw_complete(
  job uuid,token uuid,op uuid,req uuid,reservation uuid,kid text,observed text,rv text)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare expected text;
begin
  if rv is null or length(btrim(rv)) not between 1 and 256
    or (observed is not null and observed !~ '^[A-Za-z0-9_-]{43}$') then return false; end if;
  select thumbprint into expected from amux.app_api_scoped_withdrawals where request_id=req for update;
  if not found or (expected is not null and observed is distinct from expected)
    or not app_api_writer.app_api_scoped_key_can_withdraw(job,token,op,req,reservation,kid,expected)
    then return false; end if;
  update amux.app_api_scoped_withdrawals set removed_at=clock_timestamp(),
    writer_resource_version=rv,writer_thumbprint=observed,writer_lease=null,writer_lease_until=null
    where request_id=req;
  return true;
end $$;

-- The gateway-specific writer login receives EXECUTE out of band as in 4B.3.
revoke all on function app_api_writer.app_api_scoped_key_can_append(uuid,uuid),
  app_api_writer.app_api_scoped_key_withdraw_claim(text,integer),
  app_api_writer.app_api_scoped_key_can_withdraw(uuid,uuid,uuid,uuid,uuid,text,text),
  app_api_writer.app_api_scoped_key_withdraw_complete(uuid,uuid,uuid,uuid,uuid,text,text,text)
  from public,anon,authenticated,service_role;
