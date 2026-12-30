-- Existing gateways are active until their operator explicitly records a
-- verified withdrawal. This flag does not authorize or disable APIG.
alter table amux.app_api_environments add column kong_retired_at timestamptz;

create function amux.app_api_guard_kong_retirement() returns trigger
language plpgsql security definer set search_path=pg_catalog,amux set row_security=off as $$
begin
  if tg_op='INSERT' then
    if new.kong_retired_at is not null then raise exception 'app_api_gateway_not_drained' using errcode='PT409'; end if;
    return new;
  end if;
  if old.kong_retired_at is not null then
    if row(new.kong_retired_at,new.generation,new.applied_generation,new.direct_write_hash)
       is distinct from row(old.kong_retired_at,old.generation,old.applied_generation,old.direct_write_hash) then
      raise exception 'app_api_gateway_retired' using errcode='PT409';
    end if;
  elsif new.kong_retired_at is not null then
    if (select count(*) from pg_proc where
         (oid='amux.app_api_withdraw_role(uuid,uuid,text,uuid)'::regprocedure and md5(prosrc)='247347f14c66197d429e145573c82775')
         or (oid='amux.app_api_invalidate_app()'::regprocedure and md5(prosrc)='91b81a6137fd1f1d23281cca8e81ee90'))<>2 then
      raise exception 'app_api_lifecycle_not_ready' using errcode='PT409';
    end if;
    if old.generation<>old.applied_generation or old.direct_write_hash is not null
       or new.generation<>old.generation or new.applied_generation<>old.applied_generation or new.direct_write_hash is not null
       or exists(select from amux.app_api_jobs where environment_id=old.id and state not in ('superseded','succeeded'))
       or exists(select from amux.app_api_stage_one_routes where environment_id=old.id and enabled)
       or exists(select from amux.app_api_stage_one_route_callers c join amux.app_api_stage_one_routes r
                   on r.id=c.route_id where r.environment_id=old.id)
       or exists(select from amux.app_api_direct_routes where environment_id=old.id)
       or exists(select from amux.app_api_key_jobs where environment_id=old.id)
       or exists(select from amux.app_api_scoped_key_jobs where gateway_environment_id=old.id)
       or exists(select from amux.app_api_withdrawal_queue where gateway_environment_id=old.id)
       or exists(select from amux.app_api_scoped_withdrawals where gateway_environment_id=old.id and acknowledged_at is null)
       or exists(select from amux.app_api_environment_edges where gateway_environment_id=old.id)
       or exists(select from amux.app_api_environment_identities where environment_id=old.id)
       or exists(select from amux.app_api_apig_gateways where gateway_environment_id=old.id) then
      raise exception 'app_api_gateway_not_drained' using errcode='PT409';
    end if;
  end if;
  return new;
end $$;
revoke all on function amux.app_api_guard_kong_retirement() from public,anon,authenticated,service_role;
create trigger guard_kong_retirement before insert or update of kong_retired_at,generation,applied_generation,direct_write_hash
  on amux.app_api_environments for each row execute function amux.app_api_guard_kong_retirement();

-- Serialize every producer, including retries which need not advance generation.
-- Raising rolls back the caller's entire mutation, including any route or secret.
create function amux.app_api_guard_kong_job() returns trigger
language plpgsql security definer set search_path=pg_catalog,amux as $$
declare gateway uuid; retired timestamptz;
begin
  if tg_table_name='app_api_scoped_key_jobs' then gateway:=new.gateway_environment_id;
  else gateway:=new.environment_id; end if;
  select kong_retired_at into strict retired from amux.app_api_environments where id=gateway for share;
  if retired is not null then
    raise exception 'app_api_gateway_retired' using errcode='PT409';
  end if;
  return new;
end $$;
revoke all on function amux.app_api_guard_kong_job() from public,anon,authenticated,service_role;
create trigger guard_kong_job before insert or update of state on amux.app_api_jobs
  for each row execute function amux.app_api_guard_kong_job();
create trigger guard_kong_key_job before insert on amux.app_api_key_jobs
  for each row execute function amux.app_api_guard_kong_job();
create trigger guard_scoped_kong_key_job before insert on amux.app_api_scoped_key_jobs
  for each row execute function amux.app_api_guard_kong_job();

-- Enrollment retry and risk acceptance can change state without a queue job.
-- Their receipt is inserted in the same transaction. Historical replays only read.
create trigger guard_kong_command before insert on amux.app_api_stage_one_idempotency
  for each row execute function amux.app_api_guard_kong_job();
