-- Role registration is independent of route grants and of actual deployment.
create table if not exists amux.app_api_enrollments (
 environment_id uuid not null references amux.app_api_environments(id),
 team_id uuid not null, app_id uuid not null, role text not null check(role in ('caller','provider')),
 reservation_id uuid not null unique default gen_random_uuid(),
 version integer not null default 1, revision integer not null default 1 check(revision=1),
 state text not null check(state in ('provisioning_key','waiting_projection','waiting_deploy','verifying','ready','failed','suspended')),
 attempt_id uuid, thumbprint text check(thumbprint ~ '^[A-Za-z0-9_-]{43}$'),
 guard_status text not null default 'unverified' check(guard_status in ('unverified','probe_passed','risk_accepted')),
 error_code text, updated_at timestamptz not null default clock_timestamp(),
 primary key(environment_id,team_id,app_id,role),
 foreign key(app_id,team_id) references amux.apps(id,team_id) on delete cascade
);
create index if not exists app_api_enrollments_app on amux.app_api_enrollments(app_id);
create table if not exists amux.app_api_key_jobs (
 id uuid primary key default gen_random_uuid(),
 reservation_id uuid not null unique references amux.app_api_enrollments(reservation_id) on delete cascade,
 environment_id uuid not null, app_id uuid not null, revision integer not null check(revision=1),
 worker_id text, lease uuid, lease_until timestamptz, retries integer not null default 0,
 unique(environment_id,app_id,revision)
);
-- Login binding is provisioned out of band. Never trust a client GUC or JWT.
create table if not exists amux.app_api_writer_scope (
 login name primary key, environment_id uuid not null references amux.app_api_environments(id)
);
alter table amux.app_api_writer_scope enable row level security;
alter table amux.app_api_enrollments enable row level security;
alter table amux.app_api_key_jobs enable row level security;
revoke all on amux.app_api_writer_scope,amux.app_api_enrollments,amux.app_api_key_jobs
 from public,anon,authenticated,service_role;
comment on table amux.app_api_enrollments is 'ops-mcp-reader: business';
-- Lease tokens and database login bindings deliberately excluded from Ops readers.
do $$ begin
 if to_regprocedure('ops_mcp_reader_admin.reconcile_business_reads()') is not null then
  perform ops_mcp_reader_admin.reconcile_business_reads();
 end if;
end $$;

create or replace function amux.app_api_registry_allowed(p_environment_id uuid,p_app_id uuid,p_team_allowlist uuid[])
returns boolean language sql stable security definer set search_path=pg_catalog,amux as $$
 select exists(select from amux.apps a join amux.teams t on t.id=a.team_id and t.oid=a.org_id
  join amux.app_links l on l.app_id=a.id and l.team_id=a.team_id
  join amux.app_api_environments e on e.id=p_environment_id
  where a.id=p_app_id and a.team_id=any(p_team_allowlist) and array_position(p_team_allowlist,null) is null);
$$;

create or replace function amux.app_api_enrollment_lock(p_environment_id uuid,p_app_id uuid,p_caller_user_id uuid,p_team_allowlist uuid[])
returns uuid language plpgsql security definer set search_path=pg_catalog,amux as $$
declare tid uuid;
begin
 select team_id into tid from amux.apps where id=p_app_id for update;
 if not amux.app_api_registry_allowed(p_environment_id,p_app_id,p_team_allowlist) then
  raise exception using errcode='PT404',message='app_api_not_found';
 end if;
 perform 1 from amux.app_links where app_id=p_app_id and team_id=tid for share;
 if not found then raise exception using errcode='PT404',message='app_api_not_found';end if;
 perform amux.app_api_stage_one_lock_admin(p_app_id,p_caller_user_id);
 perform 1 from amux.actors x join amux.members m on m.id=x.id
  where x.team_id=tid and x.user_id=p_caller_user_id and x.actor_type='member' and m.status='active' for share;
 if not found then raise exception using errcode='PT403',message='app_api_forbidden'; end if;
 perform 1 from amux.app_api_environments where id=p_environment_id for update;
 if not found or not amux.app_api_registry_allowed(p_environment_id,p_app_id,p_team_allowlist) then
  raise exception using errcode='PT404',message='app_api_not_found';
 end if;
 return tid;
end $$;

create or replace function amux.app_api_get_enrollment(p_environment_id uuid,p_app_id uuid,p_caller_user_id uuid,p_team_allowlist uuid[])
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux as $$
begin
 perform amux.app_api_enrollment_lock(p_environment_id,p_app_id,p_caller_user_id,p_team_allowlist);
 return jsonb_build_object('environmentId',p_environment_id,'appId',p_app_id,'caller',null,'provider',null) ||
 coalesce((select jsonb_object_agg(role,jsonb_build_object('version',version,'revision',revision,
  'state',state,'deployedRevision',case when attempt_id is not null then revision end,
  'attemptId',attempt_id,'errorCode',error_code,'updatedAt',updated_at,
  'riskCodes',case when role='provider' and guard_status<>'probe_passed' then '["guard_unverified"]'::jsonb else '[]'::jsonb end)
  || case when role='provider' then jsonb_build_object('thumbprint',thumbprint,'guardStatus',guard_status,
   'appCode',(select app_code from amux.apps where id=p_app_id)) else '{}'::jsonb end)
  from amux.app_api_enrollments where environment_id=p_environment_id and app_id=p_app_id),'{}'::jsonb);
end $$;

-- Removing a single caller must not revoke the other callers on that route.
create or replace function amux.app_api_withdraw_role(eid uuid,aid uuid,kind text,actor uuid)
returns void language plpgsql security definer set search_path=pg_catalog,amux as $$
declare g bigint;
begin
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

create or replace function amux.app_api_enrollment_mutate(
 p_environment_id uuid,p_app_id uuid,p_caller_user_id uuid,p_team_allowlist uuid[],p_role text,p_idempotency_key text,
 p_action text,p_expected_version integer,p_attempt_id uuid,p_ciphertext text,p_provider_limit integer)
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux as $$
declare
 tid uuid; prior amux.app_api_stage_one_idempotency; item amux.app_api_enrollments;
 req jsonb; result jsonb; k amux.app_api_signing_keys; c amux.app_api_callers; fingerprint text; deployed uuid;
begin
 tid:=amux.app_api_enrollment_lock(p_environment_id,p_app_id,p_caller_user_id,p_team_allowlist);
 if p_role is null or p_role not in ('caller','provider') or p_action is null
  or p_action not in ('enroll','retry','suspend','acknowledge_guard_risk')
  or p_idempotency_key is null or length(btrim(p_idempotency_key))=0 or length(p_idempotency_key)>200 then
  raise exception using errcode='PT422',message='app_api_invalid_input';
 end if;
 select * into item from amux.app_api_enrollments where environment_id=p_environment_id and team_id=tid
  and app_id=p_app_id and role=p_role for update;
 req:=jsonb_build_object('appId',p_app_id,'teamId',tid,'role',p_role,'action',p_action,
  'expectedVersion',p_expected_version,'attemptId',p_attempt_id);
 select * into prior from amux.app_api_stage_one_idempotency where environment_id=p_environment_id and key=p_idempotency_key;
 if found then
  if prior.caller_user_id<>p_caller_user_id or prior.payload is distinct from
   req||jsonb_build_object('reservationId',item.reservation_id) then
   raise exception using errcode='PT409',message='app_api_idempotency_conflict';
  end if;
  return prior.result;
 end if;
 if p_action='enroll' and item.reservation_id is null then
  if p_role='caller' then
   select * into c from amux.app_api_ensure_caller(p_environment_id,p_app_id,gen_random_uuid()::text,p_ciphertext);
   select d.attempt_id into deployed from amux.app_api_stage_one_deploy_receipts d
    join amux.app_secrets s on s.app_id=d.app_id and s.kind=c.secret_kind
    join amux.apps a on a.id=d.app_id and a.fc_status='live' and a.deployed_revision=d.app_revision and a.fc_function_name=d.function_name
    where d.attempt_id=c.deployed_attempt_id and d.app_id=p_app_id and d.team_id=tid and d.environment_id=p_environment_id
    and d.caller_id=c.id and d.caller_revision=c.credential_revision and c.deployed_revision=d.caller_revision
    and c.deployed_app_revision=d.app_revision and d.caller_ciphertext_hash=encode(sha256(convert_to(s.ciphertext,'UTF8')),'hex');
  else
   if p_provider_limit is null or p_provider_limit not between 1 and 4 or
    (select count(*) from amux.app_api_enrollments where environment_id=p_environment_id and role='provider')>=p_provider_limit then
    raise exception using errcode='PT409',message='app_api_provider_limit';
   end if;
   select * into k from amux.app_api_signing_keys where environment_id=p_environment_id and app_id=p_app_id for update;
   if found then
    if k.team_id<>tid or k.key_id<>p_app_id::text||'-v1' then raise exception using errcode='PT409',message='app_api_identity_conflict';end if;
    select d.attempt_id,d.public_key_thumbprint into deployed,fingerprint from amux.app_api_stage_one_deploy_receipts d
     join amux.apps a on a.id=d.app_id and a.fc_status='live' and a.deployed_revision=d.app_revision and a.fc_function_name=d.function_name
     where d.attempt_id=k.deployed_attempt_id and d.app_id=p_app_id and d.team_id=tid and d.environment_id=p_environment_id
     and d.signing_key_id=k.key_id and d.signing_key_revision=k.revision;
   end if;
  end if;
  insert into amux.app_api_enrollments(environment_id,team_id,app_id,role,state,attempt_id,thumbprint)
  values(p_environment_id,tid,p_app_id,p_role,case when p_role='caller' then
   case when deployed is null then 'waiting_deploy' else 'ready' end
   when k.app_id is null then 'provisioning_key' else 'waiting_projection' end,deployed,fingerprint) returning * into item;
  if item.state='provisioning_key' then
   insert into amux.app_api_key_jobs(reservation_id,environment_id,app_id,revision)
    values(item.reservation_id,p_environment_id,p_app_id,1);
  end if;
 elsif p_action<>'enroll' then
  if item.version is null or item.version is distinct from p_expected_version then
   raise exception using errcode='PT409',message='app_api_version_conflict';end if;
  if p_action='suspend' then
   perform amux.app_api_withdraw_role(p_environment_id,p_app_id,p_role,p_caller_user_id);
   update amux.app_api_key_jobs set lease=null,worker_id=null,lease_until=null where reservation_id=item.reservation_id;
   item.state:='suspended';item.guard_status:='unverified';
  elsif p_action='acknowledge_guard_risk' then
   if p_role<>'provider' or item.state not in ('failed','verifying') or p_attempt_id is null
    or p_attempt_id is distinct from item.attempt_id or item.error_code is distinct from 'guard_unverified' then
    raise exception using errcode='PT409',message='app_api_version_conflict';end if;
   item.guard_status:='risk_accepted'; item.state:='verifying';
  else
   if item.state not in ('failed','suspended') then raise exception using errcode='PT409',message='app_api_version_conflict';end if;
   item.state:=case when p_role='caller' then case when item.attempt_id is null then 'waiting_deploy' else 'ready' end
    when exists(select from amux.app_api_key_jobs where reservation_id=item.reservation_id) then 'provisioning_key'
    else 'waiting_projection' end;
  end if;
  update amux.app_api_enrollments set state=item.state,guard_status=item.guard_status,error_code=null,
   updated_at=clock_timestamp(),version=version+1 where reservation_id=item.reservation_id;
 end if;
 result:=amux.app_api_get_enrollment(p_environment_id,p_app_id,p_caller_user_id,p_team_allowlist);
 insert into amux.app_api_stage_one_idempotency(environment_id,key,caller_user_id,payload,result)
  values(p_environment_id,p_idempotency_key,p_caller_user_id,req||jsonb_build_object('reservationId',item.reservation_id),result);
 return result;
end $$;

create or replace function amux.app_api_enroll_role(p_environment_id uuid,p_app_id uuid,p_caller_user_id uuid,
 p_team_allowlist uuid[],p_role text,p_idempotency_key text,p_ciphertext text,p_provider_limit integer default 4)
returns jsonb language sql security definer set search_path=pg_catalog,amux as $$
 select amux.app_api_enrollment_mutate($1,$2,$3,$4,$5,$6,'enroll',null,null,$7,$8);
$$;
create or replace function amux.app_api_enrollment_action(p_environment_id uuid,p_app_id uuid,p_caller_user_id uuid,
 p_team_allowlist uuid[],p_role text,p_idempotency_key text,p_action text,p_expected_version integer,p_attempt_id uuid)
returns jsonb language sql security definer set search_path=pg_catalog,amux as $$
 select amux.app_api_enrollment_mutate($1,$2,$3,$4,$5,$6,nullif($7,'enroll'),$8,$9,null,4);
$$;

-- No USAGE on amux for the writer. Existing PUBLIC routines in that schema
-- must stay unreachable, including any created by future migrations.
-- PG17 checks database CREATE before IF NOT EXISTS. The Hangzhou runner
-- owns this pre-provisioned schema but does not have database-wide CREATE.
do $$ begin
 if to_regnamespace('app_api_writer') is null then
  create schema app_api_writer;
 elsif not exists(select from pg_namespace where nspname='app_api_writer'
    and pg_has_role(current_user,nspowner,'USAGE')) then
  raise exception 'app_api_writer must be owned by the migration role';
 end if;
end $$;
revoke all on schema app_api_writer from public,anon,authenticated,service_role;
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
 where r.state='provisioning_key' and (q.lease_until is null or q.lease_until<=clock_timestamp())
 order by q.retries,q.id limit 1 for update of q skip locked;
 if not found then return null;end if;
 update amux.app_api_key_jobs set worker_id=p_worker_id,lease=gen_random_uuid(),
  lease_until=clock_timestamp()+make_interval(secs=>p_lease_seconds),retries=retries+1
  where id=j.id returning * into j;
 return jsonb_build_object('jobId',j.id,'lease',j.lease,'environmentId',j.environment_id,'appId',j.app_id,
  'revision',j.revision,'reservationId',j.reservation_id);
end $$;

create or replace function amux.app_api_key_finish(p_job_id uuid,p_lease uuid,p_public_key_pem text,p_thumbprint text,p_code text)
returns boolean language plpgsql security definer set search_path=pg_catalog,amux as $$
declare j amux.app_api_key_jobs; r amux.app_api_enrollments;
begin
 select q.* into j from amux.app_api_key_jobs q
 join amux.app_api_writer_scope w on w.environment_id=q.environment_id and w.login=session_user
 join amux.apps a on a.id=q.app_id join amux.teams t on t.id=a.team_id and t.oid=a.org_id
 where q.id=p_job_id and q.lease=p_lease for update of a;
 if not found then return false;end if;
 select * into r from amux.app_api_enrollments where reservation_id=j.reservation_id
  and role='provider' and environment_id=j.environment_id and app_id=j.app_id and revision=j.revision
  and state='provisioning_key' for update;
 if not found then return false;end if;
 perform 1 from amux.app_api_key_jobs where id=j.id and lease=p_lease and lease_until>clock_timestamp() for update;
 if not found then return false;end if;
 if p_code is null then
  if p_thumbprint is null or p_thumbprint !~ '^[A-Za-z0-9_-]{43}$' or p_public_key_pem is null
   or length(p_public_key_pem)>4096 or p_public_key_pem !~ E'^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----\n?$' then
   return false;
  end if;
  insert into amux.app_api_signing_keys(environment_id,team_id,app_id,key_id,public_key_pem)
   values(r.environment_id,r.team_id,r.app_id,r.app_id::text||'-v1',p_public_key_pem) on conflict do nothing;
  if not found then return false;end if;
  delete from amux.app_api_key_jobs where id=j.id;
 else
  if p_code not in ('KEY_CONFLICT','KEY_CAPACITY','KEY_WRITE_FAILED','KEY_UNPROVEN') then return false;end if;
  update amux.app_api_key_jobs set lease=null,worker_id=null,lease_until=null where id=j.id;
 end if;
 update amux.app_api_enrollments set thumbprint=p_thumbprint,state=case when p_code is null then 'waiting_projection' else 'failed' end,
  error_code=p_code,version=version+1,updated_at=clock_timestamp() where reservation_id=r.reservation_id;
 return true;
end $$;
create or replace function app_api_writer.app_api_key_complete(p_job_id uuid,p_lease uuid,p_public_key_pem text,p_thumbprint text)
returns boolean language sql strict security definer set search_path=pg_catalog,amux as $$
 select amux.app_api_key_finish($1,$2,$3,$4,null);
$$;
create or replace function app_api_writer.app_api_key_fail(p_job_id uuid,p_lease uuid,p_code text)
returns boolean language sql strict security definer set search_path=pg_catalog,amux as $$
 select amux.app_api_key_finish($1,$2,null,null,$3);
$$;
revoke all on all functions in schema app_api_writer from public,anon,authenticated,service_role;

create or replace function amux.app_api_registry_list_routes(
 p_caller_user_id uuid,p_target_app_id uuid,p_environment_id uuid,p_team_allowlist uuid[])
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux as $$
begin
 perform amux.app_api_enrollment_lock($3,$2,$1,$4);
 return amux.app_api_stage_one_list_routes($1,$2,$3);
end $$;
create or replace function amux.app_api_registry_put_route(
 p_caller_user_id uuid,p_environment_id uuid,p_target_app_id uuid,p_route_id uuid,p_expected_version integer,
 p_input jsonb,p_idempotency_key text,p_app_allowlist uuid[] default null,p_team_allowlist uuid[] default null)
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux as $$
declare result jsonb;
begin
 -- Delegate validation and ordered multi-App locks. A scope failure rolls
 -- back every side effect including the job, audit and idempotency receipt.
 result:=amux.app_api_stage_one_put_route($1,$2,$3,$4,$5,$6,$7,$8);
 perform amux.app_api_enrollment_lock($2,$3,$1,$9);
 if (p_input->>'enabled')::boolean and (
  not exists(select from amux.app_api_enrollments where environment_id=$2 and app_id=$3 and role='provider' and state='ready')
  or exists(select from jsonb_array_elements_text(p_input->'callerAppIds') x
   where not exists(select from amux.app_api_enrollments where environment_id=$2 and app_id=x::uuid and role='caller' and state='ready'))
 ) then raise exception using errcode='PT409',message='app_api_not_ready';end if;
 return result;
end $$;
create or replace function amux.app_api_registry_deploy_enrollment(p_environment_id uuid,p_app_id uuid,p_team_allowlist uuid[])
returns jsonb language sql stable security definer set search_path=pg_catalog,amux as $$
 select jsonb_build_object(
  'caller',case when 'caller'=any(roles) then data->'caller' end,
  'signingKey',case when 'provider'=any(roles) then data->'signingKey' end)
 from (select array_agg(role) roles,amux.app_api_stage_one_deploy_enrollment($1,$2) data
  from amux.app_api_enrollments where environment_id=$1 and app_id=$2
  and state<>'suspended' and amux.app_api_registry_allowed($1,$2,$3)) scope;
$$;

do $$ declare f regprocedure;
begin
 for f in select oid::regprocedure from pg_proc where pronamespace='amux'::regnamespace and proname in (
 'app_api_enrollment_lock','app_api_registry_allowed','app_api_enroll_role','app_api_get_enrollment',
 'app_api_enrollment_mutate','app_api_enrollment_action','app_api_withdraw_role','app_api_key_finish',
 'app_api_registry_list_routes','app_api_registry_put_route','app_api_registry_deploy_enrollment')
 loop execute format('revoke all on function %s from public,anon,authenticated,service_role',f);end loop;
end $$;
grant execute on function amux.app_api_registry_allowed(uuid,uuid,uuid[]),
 amux.app_api_enroll_role(uuid,uuid,uuid,uuid[],text,text,text,integer),
 amux.app_api_get_enrollment(uuid,uuid,uuid,uuid[]),
 amux.app_api_enrollment_action(uuid,uuid,uuid,uuid[],text,text,text,integer,uuid),
 amux.app_api_registry_list_routes(uuid,uuid,uuid,uuid[]),
 amux.app_api_registry_put_route(uuid,uuid,uuid,uuid,integer,jsonb,text,uuid[],uuid[]),
 amux.app_api_registry_deploy_enrollment(uuid,uuid,uuid[]) to service_role;

-- Public proxy checks this namespace even during a static-mode rollback.
create or replace function amux.app_api_internal_namespace_reserved(p_app_id uuid)
returns boolean language sql stable security definer set search_path=pg_catalog,amux as $$
 select exists(select from amux.app_api_enrollments where app_id=p_app_id and role='provider')
  or exists(select from amux.app_api_signing_keys where app_id=p_app_id);
$$;
revoke all on function amux.app_api_internal_namespace_reserved(uuid) from public,anon,authenticated;
grant execute on function amux.app_api_internal_namespace_reserved(uuid) to service_role;
