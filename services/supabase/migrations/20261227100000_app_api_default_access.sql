-- A default grant reuses the fenced route/job/audit transaction. Scope its
-- replay separately from static and allowlisted receipts. No key material in
-- idempotency, audit, routes or GET responses.
alter table amux.app_api_stage_one_idempotency add column default_team_id uuid;
alter table amux.app_api_enrollments add column grant_managed boolean not null default false;

create function amux.app_api_default_allowed(p_environment_id uuid,p_app_id uuid)
returns boolean language sql stable security definer set search_path=pg_catalog,amux as $$
 select exists(select from amux.app_api_enrollments r
  where r.environment_id=$1 and r.app_id=$2 and r.state<>'suspended'
   and amux.app_api_registry_allowed($1,$2,array[r.team_id]));
$$;

create function amux.app_api_default_deploy_enrollment(p_environment_id uuid,p_app_id uuid)
returns jsonb language sql stable security definer set search_path=pg_catalog,amux as $$
 select amux.app_api_registry_deploy_enrollment($1,$2,array(select team_id from amux.apps where id=$2));
$$;

create function amux.app_api_default_get_enrollment(p_environment_id uuid,p_app_id uuid,p_caller_user_id uuid)
returns jsonb language sql security definer set search_path=pg_catalog,amux as $$
 select amux.app_api_get_enrollment($1,$2,$3,array(select team_id from amux.apps where id=$2));
$$;

create function amux.app_api_default_enrollment_action(
 p_environment_id uuid,p_app_id uuid,p_caller_user_id uuid,p_role text,p_idempotency_key text,
 p_action text,p_expected_version integer,p_attempt_id uuid)
returns jsonb language sql security definer set search_path=pg_catalog,amux as $$
 select amux.app_api_enrollment_action($1,$2,$3,array(select team_id from amux.apps where id=$2),$4,$5,$6,$7,$8);
$$;

create function amux.app_api_default_readiness_candidates(p_environment_id uuid)
returns jsonb language sql stable security definer set search_path=pg_catalog,amux as $$
 select amux.app_api_readiness_candidates($1,null,array(select distinct team_id from amux.app_api_enrollments
  where environment_id=$1 and role='provider' and state in ('waiting_projection','verifying')));
$$;

-- Caller suspension, link retirement, and an explicit PUT all converge on
-- the same last-dependency check. Never discard an already leased reservation.
create function amux.app_api_cancel_unused_key() returns trigger
language plpgsql security definer set search_path=pg_catalog,amux as $$
begin
 delete from amux.app_api_key_jobs j using amux.app_api_enrollments r
 where j.reservation_id=r.reservation_id and r.grant_managed and j.retries=0
  and j.environment_id=old.environment_id and j.app_id=old.target_app_id
  and not exists(select from amux.app_api_stage_one_routes s where s.environment_id=j.environment_id
    and s.target_app_id=j.app_id and s.enabled);
 return null;
end $$;
create trigger app_api_cancel_unused_key after update of enabled on amux.app_api_stage_one_routes
 for each row when (old.enabled and not new.enabled) execute function amux.app_api_cancel_unused_key();

create function amux.app_api_default_put_route(
 p_caller_user_id uuid,p_environment_id uuid,p_target_app_id uuid,p_route_id uuid,p_expected_version integer,
 p_input jsonb,p_idempotency_key text,p_ciphertexts jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux as $$
declare
 result jsonb; tid uuid; callers uuid[]; aid uuid; candidate text; provider amux.app_api_enrollments;
 prior amux.app_api_stage_one_idempotency; k amux.app_api_signing_keys; c amux.app_api_callers; deployed uuid;
begin
 -- Serialize retries on the target and all requested apps before looking
 -- for a receipt. The stage-one RPC still validates the entire payload,
 -- locks admin witnesses, route UUID and environment, and normalizes callers.
 if jsonb_typeof(p_input->'callerAppIds') is distinct from 'array' then
  raise exception using errcode='PT422',message='app_api_invalid_input';
 end if;
 if jsonb_array_length(p_input->'callerAppIds')>100 or jsonb_typeof(p_ciphertexts) is distinct from 'object' then
  raise exception using errcode='PT422',message='app_api_invalid_input';
 end if;
 begin
  callers:=array(select x::uuid from jsonb_array_elements_text(p_input->'callerAppIds') x order by 1);
 exception when invalid_text_representation then
  raise exception using errcode='PT422',message='app_api_invalid_callers';
 end;
 perform 1 from amux.apps where id=any(array_append(callers,p_target_app_id)) order by id for update;
 select * into prior from amux.app_api_stage_one_idempotency
  where environment_id=p_environment_id and key=p_idempotency_key;
 result:=amux.app_api_stage_one_put_route($1,$2,$3,$4,$5,$6,$7);
 tid:=amux.app_api_enrollment_lock($2,$3,$1,array(select team_id from amux.apps where id=$3));
 perform 1 from amux.app_links where app_id=any(callers) and team_id=tid order by app_id for share;
 if exists(select from unnest(callers) x where not amux.app_api_registry_allowed($2,x,array[tid])) then
  raise exception using errcode='PT403',message='app_api_forbidden';
 end if;
 if prior.key is not null then
  if prior.default_team_id is distinct from tid or not exists(
   select from amux.app_api_stage_one_routes where id=$4 and environment_id=$2 and target_app_id=$3
    and team_id=tid and version=(result->>'version')::integer and desired_generation=(result->>'desiredGeneration')::bigint
  ) then raise exception using errcode='PT409',message='app_api_idempotency_conflict';end if;
  return result;
 end if;
 update amux.app_api_stage_one_idempotency set default_team_id=tid where environment_id=$2 and key=$7;
 if not (p_input->>'enabled')::boolean then return result;end if;
 if exists(select from amux.apps where id=any(array_append(callers,$3))
  and (fc_status in ('uninstalling','uninstalled','uninstall_failed') or undeploy_operation is not null)) then
  raise exception using errcode='PT403',message='app_api_forbidden';
 end if;
 if exists(select from amux.app_api_enrollments where environment_id=$2 and state='suspended'
  and ((app_id=$3 and role='provider') or (app_id=any(callers) and role='caller'))) then
  raise exception using errcode='PT409',message='app_api_not_ready';
 end if;
 -- Two batches of four within the renewal TTL. Count enabled targets,
 -- never retained identities, and never block a withdrawal.
 if (select count(distinct target_app_id) from amux.app_api_stage_one_routes
     where environment_id=$2 and enabled and target_app_id<>$3)>=8 then
  raise exception using errcode='PT409',message='app_api_provider_limit';
 end if;
 foreach aid in array callers loop
  if exists(select from amux.app_api_enrollments where environment_id=$2 and team_id=tid
    and app_id=aid and role='caller') then continue;end if;
  candidate:=p_ciphertexts->>aid::text;
  if jsonb_typeof(p_ciphertexts->aid::text) is distinct from 'string' or length(btrim(candidate)) not between 1 and 1500 then
   raise exception using errcode='PT422',message='app_api_invalid_input';
  end if;
  select * into c from amux.app_api_ensure_caller($2,aid,gen_random_uuid()::text,candidate);
  select d.attempt_id into deployed from amux.app_api_stage_one_deploy_receipts d
   join amux.app_secrets s on s.app_id=d.app_id and s.kind=c.secret_kind
   join amux.apps a on a.id=d.app_id and a.fc_status='live' and a.deployed_revision=d.app_revision and a.fc_function_name=d.function_name
   where d.attempt_id=c.deployed_attempt_id and d.app_id=aid and d.team_id=tid and d.environment_id=$2
   and d.caller_id=c.id and d.caller_revision=c.credential_revision and c.deployed_revision=d.caller_revision
   and c.deployed_app_revision=d.app_revision and d.caller_ciphertext_hash=encode(sha256(convert_to(s.ciphertext,'UTF8')),'hex');
  insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state,attempt_id,grant_managed)
   values($2,tid,aid,'caller',case when deployed is null then 'waiting_deploy' else 'ready' end,deployed,true);
 end loop;
 select * into provider from amux.app_api_enrollments where environment_id=$2 and team_id=tid
  and app_id=$3 and role='provider' for update;
 select * into k from amux.app_api_signing_keys where environment_id=$2 and app_id=$3 for update;
 if provider.reservation_id is null then
  select d.attempt_id into deployed from amux.app_api_stage_one_deploy_receipts d
   join amux.apps a on a.id=d.app_id and a.fc_status='live' and a.deployed_revision=d.app_revision and a.fc_function_name=d.function_name
   where d.attempt_id=k.deployed_attempt_id and d.app_id=$3 and d.team_id=tid and d.environment_id=$2
   and d.signing_key_id=k.key_id and d.signing_key_revision=k.revision;
  insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state,attempt_id,thumbprint,grant_managed)
   values($2,tid,$3,'provider',case when k.app_id is null then 'provisioning_key' else 'waiting_projection' end,deployed,
     (select public_key_thumbprint from amux.app_api_stage_one_deploy_receipts where attempt_id=deployed),true)
   returning * into provider;
 end if;
 if k.app_id is null and provider.grant_managed and provider.state in ('provisioning_key','waiting_projection') then
  update amux.app_api_enrollments set state='provisioning_key' where reservation_id=provider.reservation_id
   and state='waiting_projection';
  insert into amux.app_api_key_jobs(reservation_id,environment_id,app_id,revision)
   values(provider.reservation_id,$2,$3,1) on conflict(reservation_id) do nothing;
 end if;
 return result;
end $$;

-- A caller set is effective only if both its own digest and the complete
-- target binding match the trusted direct ACK. An ACK of the empty subset
-- while keys are pending is neither publication success nor failure.
create function amux.app_api_default_list_routes(p_caller_user_id uuid,p_target_app_id uuid,p_environment_id uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux as $$
declare
 tid uuid; e amux.app_api_environments; source jsonb; digest bytea; item jsonb; effective jsonb;
 roles text[]; prep text; prep_error text; result jsonb:='[]'; ack boolean;
begin
 tid:=amux.app_api_enrollment_lock($3,$2,$1,array(select team_id from amux.apps where id=$2));
 select * into e from amux.app_api_environments where id=$3;
 source:=amux.app_api_stage_one_publisher_source(e.id,e.generation);
 digest:=amux.app_api_target_hash(source,$2);
 ack:=e.stage_one_publisher_managed and e.direct_write_hash is null and exists(
  select from amux.app_api_gateway_releases g join amux.app_api_jobs j
   on j.environment_id=g.environment_id and j.generation=g.generation and j.id=g.job_id
   and j.state='succeeded' and j.publisher_snapshot_hash=g.snapshot_hash and j.stage_one_publisher_owned
   and j.publisher_ack_lease_fingerprint is not null
  where g.environment_id=e.id and g.generation=e.applied_generation and g.publisher_instance='cloud-api-direct-v1'
   and g.direct_routes_hash is not null);
 for item in select amux.app_api_stage_one_view(id) from amux.app_api_stage_one_routes
  where target_app_id=$2 and environment_id=e.id and team_id=tid order by method,path,id loop
  select t->'callerAppIds' into effective from jsonb_array_elements(source->'routes') t
   join amux.app_api_direct_routes d on d.target_app_id=$2 and d.method=t->>'method' and d.path=t->>'path'
    and d.target_hash=digest and d.callers_hash=sha256(convert_to((t->'callerAppIds')::text,'UTF8'))
    and d.environment_id=e.id and d.generation=e.applied_generation
   where ack and t->>'targetAppId'=$2::text and t->>'method'=item->>'method' and t->>'path'=item->>'path'
    and t->>'teamId'=tid::text and t ? 'attemptId';
  effective:=coalesce(effective,'[]');
  select array_agg(r.state),coalesce(
   max(r.error_code) filter(where r.role='provider'),
   case when bool_or(r.role='caller' and r.state='failed') then 'caller_failed' end
  ) into roles,prep_error from amux.app_api_enrollments r where r.environment_id=e.id and r.team_id=tid
   and ((r.role='provider' and r.app_id=$2) or (r.role='caller' and item->'callerAppIds' ? r.app_id::text));
  prep:=case
   when item->>'enabled'='false' and ack and e.applied_generation>=(item->>'desiredGeneration')::bigint
    and not exists(select from amux.app_api_direct_routes d where d.environment_id=e.id
     and d.target_app_id=$2 and d.method=item->>'method' and d.path=item->>'path') then 'disabled'
   when item->>'enabled'='false' then case when item->>'state'='failed' then 'failed' else 'publishing' end
   when jsonb_array_length(effective)>0 and effective<>item->'callerAppIds' then 'partial'
   when jsonb_array_length(effective)>0 and e.applied_generation>=(item->>'desiredGeneration')::bigint then 'ready'
   when 'suspended'=any(roles) then 'suspended'
   when 'failed'=any(roles) or item->>'errorCode'='PUBLISH_FAILED' then 'failed'
   when roles && array['provisioning_key','waiting_projection'] then 'waiting_key'
   when 'waiting_deploy'=any(roles) then 'waiting_deploy'
   when 'verifying'=any(roles) then 'verifying'
   when item->>'state' in ('failed','applied') then 'failed'
   else 'publishing' end;
  if prep in ('ready','disabled') then
   item:=item||jsonb_build_object('state',case when prep='ready' then 'applied' else 'disabled' end,
    'appliedGeneration',e.applied_generation,'riskCodes','[]'::jsonb,'errorCode',null);
  elsif prep='failed' then
   item:=item||jsonb_build_object('state','failed','appliedGeneration',null,'riskCodes',jsonb_build_array('publication_failed'),
    'errorCode',coalesce(item->>'errorCode','ROUTE_NOT_PUBLISHED'));
  else
   item:=item||'{"state":"pending","appliedGeneration":null,"riskCodes":["publication_pending"],"errorCode":null}'::jsonb;
  end if;
  result:=result||jsonb_build_array(item||jsonb_build_object('effectiveCallerAppIds',case when prep in ('ready','partial') then effective else '[]'::jsonb end,
   'preparationState',prep,'preparationErrorCode',case when (item->>'enabled')::boolean then prep_error end));
 end loop;
 return result;
end $$;

-- A version switch invalidates deployment evidence, not the grant. An
-- uninstall, team change or deletion also withdraws each dependent role.
create or replace function amux.app_api_reset_roles() returns trigger
language plpgsql security definer set search_path=pg_catalog,amux as $$
declare item amux.app_api_enrollments; retired boolean:=true;
begin
 if tg_op='UPDATE' then
  retired:=row(old.org_id,old.team_id) is distinct from row(new.org_id,new.team_id)
   or coalesce(new.fc_status in ('uninstalling','uninstalled','uninstall_failed'),false);
  if not retired and row(new.fc_status,new.fc_endpoint,new.deployed_revision,new.fc_function_name)
   is not distinct from row(old.fc_status,old.fc_endpoint,old.deployed_revision,old.fc_function_name) then return new; end if;
 end if;
 for item in select * from amux.app_api_enrollments where app_id=old.id order by environment_id,role loop
  if retired then
   perform amux.app_api_withdraw_role(item.environment_id,old.id,item.role,null);
  end if;
  if retired or item.attempt_id is not null then
   update amux.app_api_enrollments set attempt_id=null,guard_status='unverified',error_code=null,
    version=version+1,updated_at=clock_timestamp(),
    state=case when retired or state='suspended' then 'suspended' else 'waiting_deploy' end
    where reservation_id=item.reservation_id;
  end if;
 end loop;
 if tg_op='DELETE' then return old;end if;
 return new;
end $$;

-- Keep static invalidation and its one replacement job. Registry roles
-- already handled retirements above, so skip disabling their grants.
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
  update amux.app_api_callers set deployed_revision=null,deployed_app_revision=null where environment_id=eid and app_id=old.id;
  update amux.app_api_signing_keys set deployed_revision=null,deployed_app_revision=null where environment_id=eid and app_id=old.id;
  insert into amux.app_api_audit_events(environment_id,app_id,team_id,event_code,generation) values(eid,old.id,old.team_id,case when TG_OP='DELETE' then 'APP_DELETED' else 'APP_INVALIDATED' end,invalidated_generation);
 end loop;
 if TG_OP='DELETE' then return old; end if; return new;
end $$;

revoke all on function amux.app_api_cancel_unused_key() from public,anon,authenticated,service_role;
revoke all on function
 amux.app_api_default_allowed(uuid,uuid),amux.app_api_default_deploy_enrollment(uuid,uuid),
 amux.app_api_default_get_enrollment(uuid,uuid,uuid),amux.app_api_default_readiness_candidates(uuid),
 amux.app_api_default_enrollment_action(uuid,uuid,uuid,text,text,text,integer,uuid),
 amux.app_api_default_put_route(uuid,uuid,uuid,uuid,integer,jsonb,text,jsonb),
 amux.app_api_default_list_routes(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function
 amux.app_api_default_allowed(uuid,uuid),amux.app_api_default_deploy_enrollment(uuid,uuid),
 amux.app_api_default_get_enrollment(uuid,uuid,uuid),amux.app_api_default_readiness_candidates(uuid),
 amux.app_api_default_enrollment_action(uuid,uuid,uuid,text,text,text,integer,uuid),
 amux.app_api_default_put_route(uuid,uuid,uuid,uuid,integer,jsonb,text,jsonb),
 amux.app_api_default_list_routes(uuid,uuid,uuid) to service_role;

-- Preserve the existing writer-only ACL and lease fencing. An expired
-- lease may still have written material, but is no longer new work after
-- withdrawal. Re-admission reuses the reservation for crash recovery.
create or replace function app_api_writer.app_api_key_claim(p_worker_id text,p_lease_seconds integer)
returns jsonb language plpgsql strict security definer set search_path=pg_catalog,amux as $$
declare j amux.app_api_key_jobs;
begin
 if length(p_worker_id) not between 1 and 128 or p_lease_seconds not between 1 and 300 then return null;end if;
 select q.* into j from amux.app_api_key_jobs q
 join amux.app_api_writer_scope w on w.environment_id=q.environment_id and w.login=session_user
 join amux.app_api_enrollments r on r.reservation_id=q.reservation_id and r.role='provider'
  and r.environment_id=q.environment_id and r.app_id=q.app_id and r.revision=q.revision
 join amux.apps a on a.id=r.app_id and a.team_id=r.team_id
 join amux.teams t on t.id=r.team_id and t.oid=a.org_id
 join amux.app_links l on l.app_id=a.id and l.team_id=r.team_id
 where (not r.grant_managed or exists(select from amux.app_api_stage_one_routes s
   where s.environment_id=q.environment_id and s.team_id=r.team_id and s.target_app_id=q.app_id and s.enabled))
  and r.state='provisioning_key' and (q.lease_until is null or q.lease_until<=clock_timestamp())
 order by q.retries,q.id limit 1 for update of q skip locked;
 if not found then return null;end if;
 update amux.app_api_key_jobs set worker_id=p_worker_id,lease=gen_random_uuid(),
  lease_until=clock_timestamp()+make_interval(secs=>p_lease_seconds),retries=retries+1
  where id=j.id returning * into j;
 return jsonb_build_object('jobId',j.id,'lease',j.lease,'environmentId',j.environment_id,'appId',j.app_id,
  'revision',j.revision,'reservationId',j.reservation_id);
end $$;


create or replace function amux.app_api_retire_installation(aid uuid,tid uuid)
returns void language plpgsql security definer set search_path=pg_catalog,amux as $$
declare eid uuid;
begin
 perform 1 from amux.apps where id=aid for update;
 if not found then return;end if;
 -- Updating apps during finalize projects a link again, even if an
 -- administrator unlinked while the provider operation was in flight.
 update amux.app_lifecycle_operations set snapshot=snapshot||'{"appApiRetired":true}'::jsonb
  where app_id=aid and kind='deploy' and status in ('pending','running');
 for eid in select e.id from amux.app_api_environments e where e.id in (
   select environment_id from amux.app_api_enrollments where app_id=aid and team_id=tid
   union select environment_id from amux.app_api_callers where app_id=aid and team_id=tid
   union select environment_id from amux.app_api_signing_keys where app_id=aid and team_id=tid
  ) order by e.id for update loop
  perform amux.app_api_withdraw_role(eid,aid,'caller',null);
  perform amux.app_api_withdraw_role(eid,aid,'provider',null);
  update amux.app_api_callers set deployed_revision=null,deployed_app_revision=null where environment_id=eid and app_id=aid;
  update amux.app_api_signing_keys set deployed_revision=null,deployed_app_revision=null where environment_id=eid and app_id=aid;
  delete from amux.app_api_enrollments where environment_id=eid and app_id=aid;
 end loop;
end $$;

-- Unlinking removes the enrollment; legacy finalize would otherwise see
-- an empty role set and accept a late receipt against retained key metadata.
create function amux.app_api_check_receipt_installation() returns trigger
language plpgsql security definer set search_path=pg_catalog,amux as $$
begin
 perform 1 from amux.app_links l join amux.teams t on t.id=l.team_id
  join amux.apps a on a.id=l.app_id and a.org_id=t.oid and a.team_id=t.id
  where l.team_id=new.team_id and l.app_id=new.app_id
   and not exists(select from amux.app_lifecycle_operations o
    where o.id=new.operation_id and (o.snapshot ? 'appApiRetired' or o.started_at<l.created_at))
  for share of l,t;
 if not found then raise exception using errcode='PT409',message='app_api_deployment_attempt_mismatch';end if;
 return new;
end $$;
revoke all on function amux.app_api_check_receipt_installation() from public,anon,authenticated,service_role;
create trigger app_api_check_receipt_installation before insert on amux.app_api_stage_one_deploy_receipts
 for each row execute function amux.app_api_check_receipt_installation();
