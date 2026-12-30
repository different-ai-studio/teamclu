-- Run as the existing owner after the additive migration. Reject definition drift.
do $install$
begin
 perform kong_retired_at from amux.app_api_environments limit 0;
 if (select count(*) from pg_proc where proowner=current_user::regrole and prosecdef and
     ((oid='amux.app_api_withdraw_role(uuid,uuid,text,uuid)'::regprocedure and md5(prosrc) in ('3114f5f2cbb506272f687d1c672e9b82','247347f14c66197d429e145573c82775'))
      or (oid='amux.app_api_invalidate_app()'::regprocedure and md5(prosrc) in ('59734ab5418b2d97db4b350768eb0d6b','91b81a6137fd1f1d23281cca8e81ee90'))))<>2 then
  raise exception 'unexpected lifecycle owner or definition';
 end if;
-- Install after the additive migration and before marking any gateway retired.
-- Run in one transaction as the existing function owner. Preserve ACL and owner.
create or replace function amux.app_api_withdraw_role(eid uuid,aid uuid,kind text,actor uuid)
returns void language plpgsql security definer set search_path=pg_catalog,amux as $$
declare g bigint; retired timestamptz;
begin
 -- A NULL actor denotes cleanup by an App/link lifecycle trigger. The
 -- retirement check already proved there are no grants left to retract.
 select kong_retired_at into retired from amux.app_api_environments where id=eid for update;
 if retired is not null then
  if actor is null then return; end if;
  raise exception 'app_api_gateway_retired' using errcode='PT409';
 end if;
 select generation into g from amux.app_api_enqueue(eid,aid,gen_random_uuid()::text);
 update amux.app_api_stage_one_routes r set version=version+1,desired_generation=g,updated_at=clock_timestamp(),
  updated_by=coalesce(actor,updated_by),
  enabled=enabled and kind='caller' and exists(select from amux.app_api_stage_one_route_callers c
   where c.route_id=r.id and c.caller_app_id<>aid)
 where r.environment_id=eid and ((kind='provider' and r.target_app_id=aid) or
  (kind='caller' and exists(select from amux.app_api_stage_one_route_callers c where c.route_id=r.id and c.caller_app_id=aid)));
 delete from amux.app_api_stage_one_route_callers c using amux.app_api_stage_one_routes r
  where c.route_id=r.id and r.environment_id=eid and
  ((kind='caller' and c.caller_app_id=aid) or (kind='provider' and r.target_app_id=aid));
end $$;

create or replace function amux.app_api_invalidate_app() returns trigger language plpgsql security definer set search_path=pg_catalog,amux as $$
declare eid uuid; invalidated_generation bigint;
begin
 if TG_OP='UPDATE' then
  if new.fc_function_name is not distinct from old.fc_function_name and new.fc_status is not distinct from old.fc_status and new.fc_endpoint is not distinct from old.fc_endpoint and new.deployed_revision is not distinct from old.deployed_revision then return new; end if;
 end if;
 -- Include jobs even if this app has no caller/key metadata. Lock environments in order.
 for eid in select e.id from amux.app_api_environments e where e.id in (
  select environment_id from amux.app_api_callers where app_id=old.id union
  select environment_id from amux.app_api_signing_keys where app_id=old.id union
  select environment_id from amux.app_api_jobs where app_id=old.id union
  select r.environment_id from amux.app_api_stage_one_routes r where
  (r.target_app_id=old.id or exists(select 1 from amux.app_api_stage_one_route_callers c where c.route_id=r.id and c.caller_app_id=old.id))
 ) order by e.id for update loop
  select generation into invalidated_generation from amux.app_api_environments
    where id=eid and kong_retired_at is not null;
  if not found then
   update amux.app_api_environments set generation=generation+1 where id=eid returning generation into invalidated_generation;
   update amux.app_api_jobs set state='superseded',lease_token=null,lease_owner=null,lease_until=null where environment_id=eid and state in ('queued','running');
    update amux.app_api_stage_one_routes r set enabled=false,version=version+1,desired_generation=invalidated_generation,updated_at=now()
    where r.environment_id=eid and r.enabled
     and not exists(select from amux.app_api_enrollments x where x.environment_id=eid and x.app_id=old.id
       and x.role=case when r.target_app_id=old.id then 'provider' else 'caller' end)
     and (r.target_app_id=old.id or exists(select 1 from amux.app_api_stage_one_route_callers c where c.route_id=r.id and c.caller_app_id=old.id));
   -- Never supersede a pending removal without replacement, even when every
   -- route is already disabled (or a previous App delete removed the last row).
   insert into amux.app_api_jobs(environment_id,team_id,app_id,generation) values(eid,old.team_id,old.id,invalidated_generation);
  end if;
  -- Invalidate obsolete deployment receipts and audit even on retired gateways.
  update amux.app_api_callers set deployed_revision=null,deployed_app_revision=null where environment_id=eid and app_id=old.id;
  update amux.app_api_signing_keys set deployed_revision=null,deployed_app_revision=null where environment_id=eid and app_id=old.id;
  insert into amux.app_api_audit_events(environment_id,app_id,team_id,event_code,generation) values(eid,old.id,old.team_id,case when TG_OP='DELETE' then 'APP_DELETED' else 'APP_INVALIDATED' end,invalidated_generation);
 end loop;
 if TG_OP='DELETE' then return old; end if; return new;
end $$;
end $install$;
