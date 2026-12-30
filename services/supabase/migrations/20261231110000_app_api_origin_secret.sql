-- One sealed predecessor, only for the current serving attempt. A second
-- reset must not evict it in favour of a candidate that never went live.
alter table amux.app_secrets
 add column previous_origin_revision integer,
 add column previous_origin_ciphertext text,
 add constraint origin_predecessor check(
   (previous_origin_revision is null and previous_origin_ciphertext is null)
   or (kind='app_api_origin_key' and previous_origin_revision is not null
     and previous_origin_revision between 1 and credential_revision-1
     and previous_origin_ciphertext is not null and previous_origin_ciphertext ~ '^[A-Za-z0-9+/]{95}=$'));

-- Extend A2 both on upgraded installations and when the manual cutover
-- runs later. Keep the original guard for every existing kind. The only
-- exception is an Origin Key update under this migration's definer.
create function amux.app_api_origin_guard() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if current_user<>pg_get_userbyid((select proowner from pg_proc
      where oid='amux.app_api_origin_guard()'::regprocedure))
    or new.encryption_version<>2 or new.app_environment_id is null
    or (new.ciphertext ~ '^[A-Za-z0-9+/]{95}=$') is not true
 then raise exception 'invalid_origin_secret' using errcode='23514'; end if;
 if tg_op='INSERT' then
   if new.credential_revision<>1 or new.revoked_at is not null then
     raise exception 'invalid_origin_secret' using errcode='23514'; end if;
 elsif (new.id,new.app_id,new.app_environment_id,new.kind,new.created_at)
    is distinct from (old.id,old.app_id,old.app_environment_id,old.kind,old.created_at)
    or not (
      (new.revoked_at is null and old.revoked_at is null and new.credential_revision=old.credential_revision+1
        and new.ciphertext<>old.ciphertext)
      or (pg_trigger_depth()>1 and (new.revoked_at is null)<>(old.revoked_at is null)
        and (new.ciphertext,new.credential_revision)=(old.ciphertext,old.credential_revision)))
 then raise exception 'immutable_origin_secret' using errcode='23514'; end if;
 return new;
end $$;
create trigger origin_guard before insert or update on amux.app_secrets
 for each row when (new.kind='app_api_origin_key') execute function amux.app_api_origin_guard();

create function amux.app_api_install_origin_scope() returns void
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select from amux.app_secret_mode where singleton and enabled) then
   alter table amux.app_secrets drop constraint secret_scope,
     add constraint secret_scope check(
       (kind in ('git_https_credential','oauth_client_secret') and app_environment_id is null)
       or (app_environment_id is not null and
         (kind='app_api_origin_key' or amux.is_environment_secret(app_id,kind))));
   create or replace trigger guard_scoped_secret before insert or update on amux.app_secrets
     for each row when (new.kind<>'app_api_origin_key') execute function amux.guard_scoped_secret();
 end if;
end $$;
create function amux.app_api_after_origin_cutover() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 perform amux.app_api_install_origin_scope();
 return new;
end $$;
-- Runs after install_uninstall_guard in the same cutover transaction.
create trigger origin_scope after update of enabled on amux.app_secret_mode
 for each row when (new.enabled and not old.enabled) execute function amux.app_api_after_origin_cutover();
revoke all on function amux.app_api_install_origin_scope(),amux.app_api_after_origin_cutover(),
 amux.app_api_origin_guard() from public,anon,authenticated,service_role;
select amux.app_api_install_origin_scope();

-- The purge worker only accepts suspended rows. Recycle is reversible.
-- Suspend while still active and resume only after the batch is restored.
create function amux.app_api_origin_lifecycle() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 update amux.app_secrets set revoked_at=case when new.lifecycle='recycled' then clock_timestamp() end
   where app_id=new.app_id and app_environment_id=new.id and kind='app_api_origin_key';
 return new;
end $$;
revoke all on function amux.app_api_origin_lifecycle() from public,anon,authenticated,service_role;
create trigger origin_suspend before update of lifecycle on amux.app_environments
 for each row when (old.lifecycle='active' and new.lifecycle='recycled')
 execute function amux.app_api_origin_lifecycle();
create trigger origin_resume after update of lifecycle on amux.app_environments
 for each row when (old.lifecycle='recycled' and new.lifecycle='active')
 execute function amux.app_api_origin_lifecycle();

-- B1 checks that no runtime secret remains usable before clearing the
-- serving pointer. Suspend the provider credential only within that same
-- transaction. It is owned by registration, not by the removed runtime.
create function amux.app_api_origin_uninstall() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if tg_table_name='app_environment_operations' then
   update amux.app_secrets set revoked_at=transaction_timestamp()
     where app_id=new.app_id and app_environment_id=new.environment_id
       and kind='app_api_origin_key' and revoked_at is null;
 elsif exists(select from amux.app_environment_operations where app_id=new.app_id
    and environment_id=new.id and generation=new.generation and kind='undeploy'
    and state='succeeded' and finished_at is not null) then
   update amux.app_secrets set revoked_at=null
     where app_id=new.app_id and app_environment_id=new.id and kind='app_api_origin_key'
       and revoked_at=transaction_timestamp();
 end if;
 return new;
end $$;
revoke all on function amux.app_api_origin_uninstall() from public,anon,authenticated,service_role;
create trigger origin_uninstall_suspend after update of state on amux.app_environment_operations
 for each row when (new.kind='undeploy' and old.state<>'succeeded' and new.state='succeeded')
 execute function amux.app_api_origin_uninstall();
create trigger origin_uninstall_resume after update of current_deployment_id on amux.app_environments
 for each row when (old.current_deployment_id is not null and new.current_deployment_id is null)
 execute function amux.app_api_origin_uninstall();

-- A first provider deployment has no grant edges to pin yet. Record only
-- the operation's identity reference. Do not invent a gateway or an edge.
create table amux.app_api_origin_deployments(
 operation_id uuid primary key references amux.app_environment_operations(id) on delete cascade,
 secret_id uuid not null, credential_revision integer not null check(credential_revision>0)
);
alter table amux.app_api_origin_deployments enable row level security;
revoke all on amux.app_api_origin_deployments from public,anon,authenticated,service_role;

-- Adoption and registration share the app and environment lock order.
-- Guard the first state write even when entry is through a legacy RPC.
create function amux.app_api_origin_block_adoption() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 perform amux.lock_environment_snapshots(array[new.app_id],array[new.environment_id]);
 if exists(select from amux.app_secrets where app_id=new.app_id and app_environment_id=new.environment_id
   and kind='app_api_origin_key') then raise exception 'fc_operation_blocked' using errcode='PT409'; end if;
 return new;
end $$;
revoke all on function amux.app_api_origin_block_adoption() from public,anon,authenticated,service_role;
create trigger origin_block_adoption before insert on amux.app_environment_fc_state
 for each row execute function amux.app_api_origin_block_adoption();

create function amux.app_api_origin_secret(p_app_id uuid,p_app_environment_id uuid,p_user_id uuid,
 p_action text,p_candidate jsonb,p_expected_revision bigint)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid; snapshot jsonb; s amux.app_secrets; serving integer;
begin
 if p_action is null or p_action not in ('ensure','reset','read') then
   raise exception 'app_api_invalid_input' using errcode='PT422';
 end if;
 if p_action<>'read' then
   perform amux.lock_environment_snapshots(array[p_app_id],array[p_app_environment_id]);
   select x.id into actor from amux.apps a join amux.actors x on x.team_id=a.team_id
     where a.id=p_app_id and x.user_id=p_user_id and x.actor_type='member';
   if actor is null then raise exception 'app_api_forbidden' using errcode='PT403'; end if;
   snapshot:=amux.read_environment_snapshot(actor,p_app_id,p_app_environment_id);
   if amux.app_api_environment_admin(actor,snapshot) is not true then
     raise exception 'app_api_forbidden' using errcode='PT403';
   end if;
   if (snapshot @> '{"lifecycle":"active","frozen":false,"protected":false}') is not true
     or exists(select from amux.app_environment_fc_state where environment_id=p_app_environment_id)
     or not exists(select from amux.app_secret_mode where singleton and enabled)
     or exists(select from amux.app_environment_operations where environment_id=p_app_environment_id and finished_at is null)
   then raise exception 'app_api_context_conflict' using errcode='PT409'; end if;
 end if;
 select * into s from amux.app_secrets where app_id=p_app_id and app_environment_id=p_app_environment_id
   and kind='app_api_origin_key';
 if s.revoked_at is not null then raise exception 'app_api_context_conflict' using errcode='PT409'; end if;
 if p_action='ensure' and s.id is null then
   insert into amux.app_secrets(id,app_id,app_environment_id,kind,ciphertext,encryption_version)
     values((p_candidate->>'id')::uuid,p_app_id,p_app_environment_id,'app_api_origin_key',p_candidate->>'ciphertext',2)
     returning * into s;
 elsif p_action='reset' then
   if s.id is null or p_candidate->>'id' is distinct from s.id::text
     or (p_expected_revision between greatest(1,s.credential_revision-1) and s.credential_revision) is not true
   then raise exception 'app_api_context_conflict' using errcode='PT409'; end if;
   if p_expected_revision=s.credential_revision then
     select pin.credential_revision into serving from amux.app_api_origin_deployments pin
       join amux.app_api_b1_receipts r on r.operation_id=pin.operation_id
       where r.app_id=p_app_id and r.environment_id=p_app_environment_id and pin.secret_id=s.id
         and r.attempt_id=(snapshot->>'currentDeploymentId')::uuid;
     if serving is not null and serving<>s.credential_revision and serving is distinct from s.previous_origin_revision
     then raise exception 'app_api_context_conflict' using errcode='PT409'; end if;
     update amux.app_secrets set ciphertext=p_candidate->>'ciphertext',credential_revision=credential_revision+1,
       previous_origin_revision=serving,
       previous_origin_ciphertext=case serving when s.credential_revision then s.ciphertext
         when s.previous_origin_revision then s.previous_origin_ciphertext end,
       updated_at=clock_timestamp() where id=s.id returning * into s;
   end if;
 end if;
 if s.id is null then return null; end if;
 return jsonb_build_object('id',s.id,'app_id',s.app_id,'app_environment_id',s.app_environment_id,
   'kind',s.kind,'ciphertext',s.ciphertext,'encryption_version',s.encryption_version,
   'credential_revision',s.credential_revision,'revoked_at',s.revoked_at);
exception when invalid_text_representation or check_violation or not_null_violation or unique_violation then
 raise exception 'app_api_invalid_input' using errcode='PT422';
end $$;

-- Catalog receipts remain app-wide. Pin each new document to the exact
-- environment in the same transaction, including retries by idempotency key.
create table amux.app_api_origin_documents(
 document_id uuid primary key,app_id uuid not null,app_environment_id uuid not null,
 publish_xid xid8,
 foreign key(app_id,document_id) references amux.app_api_documents(app_id,id) on delete cascade
);
alter table amux.app_api_origin_documents enable row level security;
revoke all on amux.app_api_origin_documents from public,anon,authenticated,service_role;

-- Legacy confirmations call app_api_catalog directly. Only a transaction
-- which passed the environment checks may publish a bound draft.
create function amux.app_api_origin_publication() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select from amux.app_api_origin_documents where document_id=new.document_id
    and publish_xid is distinct from pg_current_xact_id())
 then raise exception 'app_api_context_conflict' using errcode='PT409'; end if;
 return new;
end $$;
revoke all on function amux.app_api_origin_publication() from public,anon,authenticated,service_role;
create trigger origin_publication before insert on amux.app_api_document_publications
 for each row execute function amux.app_api_origin_publication();

-- The legacy publisher retires every operation omitted from the latest
-- App-wide document. Keep its registry, witness, version and receipt checks,
-- but never retire a sibling operation. Scoped removal needs a separate
-- lifecycle and is intentionally unavailable during this additive phase.
create function amux.app_api_origin_publish(p_user uuid,p_team uuid,p_app uuid,p_env uuid,p_input jsonb)
returns jsonb language plpgsql set search_path=pg_catalog as $$
declare
 d amux.app_api_documents; r amux.app_api_catalog_receipts;
 idem text:=p_input->>'idempotencyKey'; fingerprint bytea:=sha256(convert_to(p_input::text,'UTF8'));
 latest integer; result jsonb;
begin
 -- validate obtains the same app/link, grants and gateway scope locks.
 latest:=(amux.app_api_catalog(p_user,'validate',p_team,p_app,p_input)->>'version')::integer;
 perform amux.app_api_stage_one_lock_admin(p_app,p_user);
 if coalesce(length(btrim(idem)),0) not between 1 and 200
    or jsonb_typeof(p_input->'expectedVersion') is distinct from 'number'
    or coalesce(p_input->>'digest','') !~ '^[0-9a-f]{64}$'
 then raise exception 'app_api_invalid_input' using errcode='PT422'; end if;
 select * into strict d from amux.app_api_documents where app_id=p_app and id=(p_input->>'documentId')::uuid;
 result:=jsonb_build_object('documentId',d.id,'digest',d.digest,'version',d.version,'baseVersion',d.base_version);
 select * into r from amux.app_api_catalog_receipts where app_id=p_app and key=idem;
 if found then
   if (r.action,r.payload_hash,r.actor_user_id,r.document_id) is distinct from ('publish'::text,fingerprint,p_user,d.id)
   then raise exception 'app_api_idempotency_conflict' using errcode='PT409'; end if;
   return result;
 end if;
 if d.version<>latest or p_input->'expectedVersion'<>to_jsonb(latest)
   or d.base_version<>(select coalesce(max(version),0) from amux.app_api_document_publications where app_id=p_app)
   or d.digest is distinct from p_input->>'digest'
 then raise exception 'app_api_version_conflict' using errcode='PT409'; end if;
 if d.deployment_id is not null and not exists(select from amux.app_environments e
   join amux.app_environment_deployments dep on dep.environment_id=e.id and dep.id=e.current_deployment_id
     and dep.verified_id=dep.id and dep.status='succeeded' and dep.finished_at is not null
   where e.app_id=p_app and e.id=p_env and e.current_deployment_id=d.deployment_id)
 then raise exception 'app_api_deployment_stale' using errcode='PT409'; end if;
 if p_input->'confirmTeamVisibility' is distinct from 'true'::jsonb
   or coalesce(btrim(p_input->>'compatibilityPolicy'),'')='' or coalesce(btrim(p_input->>'migrationNotes'),'')=''
 then raise exception 'app_api_invalid_input' using errcode='PT422'; end if;
 perform from amux.app_api_environments where id=(p_input->>'gatewayEnvironmentId')::uuid for update;
 if not found then raise exception 'app_api_not_found' using errcode='PT404'; end if;
 if exists(select from amux.app_api_operation_versions v join amux.app_api_operations o on o.id=v.operation_id
   where v.document_id=d.id and (o.retiring_at is not null or o.retired_at is not null))
 then raise exception 'app_api_operation_inactive' using errcode='PT409'; end if;
 if coalesce(p_input->'retirementPreviews','{}'::jsonb)<>'{}'::jsonb or exists(
   select v.operation_id from amux.app_api_origin_documents x
   join amux.app_api_document_publications p using(app_id,document_id)
   join amux.app_api_operation_versions v using(app_id,document_id)
   join amux.app_api_operations o on o.id=v.operation_id
   where x.app_id=p_app and x.app_environment_id=p_env and o.retiring_at is null and o.retired_at is null
   except select operation_id from amux.app_api_operation_versions where document_id=d.id)
 then raise exception 'app_api_removal_blocked' using errcode='PT409'; end if;
 update amux.app_api_origin_documents set publish_xid=pg_current_xact_id()
   where document_id=d.id and app_environment_id=p_env;
 insert into amux.app_api_document_publications(app_id,document_id,version,publisher_user_id,compatibility_policy,migration_notes)
   values(p_app,d.id,d.version,p_user,p_input->>'compatibilityPolicy',p_input->>'migrationNotes');
 update amux.app_api_origin_documents set publish_xid=null where document_id=d.id;
 insert into amux.app_api_catalog_receipts(app_id,key,actor_user_id,action,payload_hash,document_id)
   values(p_app,idem,p_user,'publish',fingerprint,d.id);
 return result;
end $$;
revoke all on function amux.app_api_origin_publish(uuid,uuid,uuid,uuid,jsonb) from public,anon,authenticated,service_role;

create function amux.app_api_origin_catalog(p_caller_user_id uuid,p_action text,p_team_id uuid,p_app_id uuid,
 p_input jsonb,p_app_environment_id uuid,p_candidate jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare result jsonb;
begin
 if p_action is null or p_action not in ('draft','publish') then
   raise exception 'app_api_invalid_input' using errcode='PT422';
 end if;
 perform from amux.apps where id=p_app_id for update;
 if p_app_environment_id is null then
   if p_candidate is not null or exists(select from amux.app_secrets where app_id=p_app_id and kind='app_api_origin_key')
   then raise exception 'app_api_context_conflict' using errcode='PT409'; end if;
   return amux.app_api_catalog(p_caller_user_id,p_action,p_team_id,p_app_id,p_input);
 end if;
 if p_action='publish' and not exists(select from amux.app_api_origin_documents where
   app_id=p_app_id and app_environment_id=p_app_environment_id and document_id::text=p_input->>'documentId')
 then raise exception 'app_api_context_conflict' using errcode='PT409'; end if;
 perform amux.app_api_origin_secret(p_app_id,p_app_environment_id,p_caller_user_id,'ensure',
   case when p_action='draft' then p_candidate end,null);
 -- Include the environment in the original receipt fingerprint. A replay
 -- must not turn a historical App-wide publication into a scoped one.
 p_input:=p_input||jsonb_build_object('originAppEnvironmentId',p_app_environment_id);
 if p_action='publish' then
   return amux.app_api_origin_publish(p_caller_user_id,p_team_id,p_app_id,p_app_environment_id,p_input);
 end if;
 -- Legacy draft accepts only the App projection's deployment. Require
 -- independent evidence for this specific environment before delegating.
 if p_input->>'deploymentId' is not null and not exists(select from amux.app_environments e
   join amux.app_environment_deployments dep on dep.environment_id=e.id and dep.id=e.current_deployment_id
     and dep.verified_id=dep.id and dep.status='succeeded' and dep.finished_at is not null
   where e.app_id=p_app_id and e.id=p_app_environment_id and e.current_deployment_id::text=p_input->>'deploymentId')
 then raise exception 'app_api_deployment_stale' using errcode='PT409'; end if;
 result:=amux.app_api_catalog(p_caller_user_id,p_action,p_team_id,p_app_id,p_input);
 insert into amux.app_api_origin_documents(document_id,app_id,app_environment_id)
   values((result->>'documentId')::uuid,p_app_id,p_app_environment_id) on conflict do nothing;
 if not exists(select from amux.app_api_origin_documents where document_id=(result->>'documentId')::uuid
   and app_id=p_app_id and app_environment_id=p_app_environment_id)
 then raise exception 'app_api_context_conflict' using errcode='PT409'; end if;
 return result;
end $$;
revoke all on function amux.app_api_origin_secret(uuid,uuid,uuid,text,jsonb,bigint),
 amux.app_api_origin_catalog(uuid,text,uuid,uuid,jsonb,uuid,jsonb) from public,anon,authenticated;
grant execute on function amux.app_api_origin_secret(uuid,uuid,uuid,text,jsonb,bigint),
 amux.app_api_origin_catalog(uuid,text,uuid,uuid,jsonb,uuid,jsonb) to service_role;

create or replace function amux.app_api_b1_lock(p_app uuid,p_environment uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
declare
  ids uuid[]:=amux.app_api_b1_lock_edges(p_app,p_environment);
  apps uuid[]; envs uuid[];
begin
  if cardinality(ids)>0 then
    select array_agg(a order by a,e),array_agg(e order by a,e) into apps,envs
      from amux.app_api_environment_edges x cross join lateral (values
        (x.caller_app_id,x.caller_app_environment_id),(x.target_app_id,x.target_app_environment_id)) p(a,e)
      where x.id=any(ids);
    perform amux.lock_environment_snapshots(apps,envs);
  else
    perform from amux.apps where id=p_app for no key update;
  end if;
  -- Never acquire a newly discovered peer lock out of order.
  if ids is distinct from amux.app_api_b1_lock_edges(p_app,p_environment) then
    raise exception 'deployment_peers_changed' using errcode='40001';
  end if;
  return cardinality(ids)>0
    or exists(select from amux.app_secrets where app_id=p_app and app_environment_id=p_environment
      and kind='app_api_origin_key')
    or exists(select from amux.app_api_scoped_placements where app_id=p_app)
    or exists(select from amux.app_api_environment_identities where app_id=p_app)
    or exists(select from amux.app_environment_gateways where app_id=p_app);
end $$;

-- Keep the original B1 owner, callers, ACLs and lock order. The four-
-- argument admission path alone freezes an APIG intent. A Kong provider
-- identity remains mandatory for every non-APIG scope.
create or replace function amux.app_api_b1_check(p_app uuid,p_environment uuid,p_action text,p_operation uuid,
  p_failure_digest text,p_admit boolean)
returns boolean language plpgsql set search_path=pg_catalog as $$
declare
  o amux.app_environment_operations; edge amux.app_api_environment_edges;
  ids uuid[]; saved uuid[]; facts jsonb; batch jsonb:='{}'; s jsonb;
  c uuid; ce uuid; t uuid; te uuid; g uuid; caller jsonb; provider jsonb;
  origin_id uuid; origin_revision integer; pinned amux.app_api_origin_deployments;
  revoked boolean:=false; bind_new boolean; apig boolean;
begin
  if p_action is distinct from 'deploy' or p_operation is null then return false; end if;
  select * into o from amux.app_environment_operations where id=p_operation and app_id=p_app
    and environment_id=p_environment and kind=p_action and (finished_at is null
      or (state='failed' and result_hash=p_failure_digest)) for update;
  if not found then return false; end if;
  saved:=array(select edge_id from amux.app_api_deploy_scopes where operation_id=o.id order by edge_id);
  select id,credential_revision into origin_id,origin_revision from amux.app_secrets
    where app_id=p_app and app_environment_id=p_environment and kind='app_api_origin_key'
      and revoked_at is null and encryption_version=2;
  select * into pinned from amux.app_api_origin_deployments where operation_id=o.id;
  bind_new:=cardinality(saved)=0 and pinned.operation_id is null;
  if not bind_new and (pinned.secret_id,pinned.credential_revision)
      is distinct from (origin_id,origin_revision) then return false; end if;
  if bind_new and (not p_admit or o.state<>'reserved' or p_failure_digest is not null) then return false; end if;
  ids:=array(select id from amux.app_api_environment_edges where
    p_environment in (caller_app_environment_id,target_app_environment_id)
    and (revoked_at is null or id=any(saved)) order by id for share);
  if (not bind_new and ids<>saved) or (cardinality(ids)=0 and
     (origin_id is null or exists(select from amux.environment_gateway_dependencies where app_id=p_app)
       or exists(select from amux.app_environment_gateways where app_id=p_app))) then return false; end if;
  if p_failure_digest is not null then
    if o.lease_until is not null or o.request_hash is null or not (o.snapshot ? 'sourcePin')
      or not exists(select from amux.app_environment_deployments d
        where d.environment_id=p_environment and d.id=o.attempt_id and d.generation=o.generation
          and d.actor_id=o.actor_id and d.release_id is not null and d.git_sha=o.source_sha
          and d.config_ref is not distinct from (o.snapshot->>'configRevision')
          and ((o.state='deploying' and o.finished_at is null and d.status='running' and d.finished_at is null)
            or (o.state='failed' and o.finished_at is not null and d.status='failed'
              and d.finished_at is not null and d.error_code='finish')) for update)
    then return false; end if;
  elsif o.state='deploying' then
    if o.lease_until is not null or o.request_hash is null or not exists(
      select from amux.app_environment_deployments d where d.environment_id=p_environment and d.id=o.attempt_id
      and d.generation=o.generation and d.status='running' and d.release_id is not null)
    then return false; end if;
  elsif o.lease_until is null or o.lease_until<=clock_timestamp() then return false;
  end if;
  s:=amux.read_environment_snapshot(o.actor_id,p_app,p_environment);
  if (s @> '{"effectiveRole":"admin","lifecycle":"active","protected":false,"frozen":false}'
    and s->>'generation'=o.generation::text and s->>'bindingRevision'=o.binding_revision::text) is not true
    or not exists(select from amux.app_environments where id=p_environment and latest_attempt_id=o.attempt_id
      and current_deployment_id is distinct from o.attempt_id) then return false; end if;

  for edge in select * from amux.app_api_environment_edges where id=any(ids) order by id loop
    apig:=exists(select from amux.app_api_apig_rules r where r.edge_id=edge.id
      and (r.gateway_environment_id,r.caller_environment_id,r.target_environment_id,r.method,r.path)
        =(edge.gateway_environment_id,edge.caller_app_environment_id,edge.target_app_environment_id,edge.method,edge.path));
    if apig=edge.scoped_projection then return false; end if;
    if edge.revoked_at is not null then
      if p_failure_digest is null or edge.current_request is not null or edge.confirmed_request is not null
        or o.finished_at<edge.revoked_at then return false; end if;
      revoked:=true;
    end if;
    c:=edge.caller_app_id; t:=edge.target_app_id; ce:=edge.caller_app_environment_id;
    te:=edge.target_app_environment_id; g:=edge.gateway_environment_id;
    if (p_app,p_environment) not in ((c,ce),(t,te)) or c=t
      or exists(select from amux.app_environment_operations where environment_id in (ce,te)
        and id<>o.id and finished_at is null)
      or exists(select from amux.environment_gateway_dependencies where app_id in (c,t))
      or exists(select from amux.app_environment_gateways h where h.app_id in (c,t)
        and not exists(select from amux.app_api_environment_edges x where x.id=any(ids)
          and x.gateway_environment_id=h.gateway_environment_id and (h.app_id,h.app_environment_id) in
            ((x.caller_app_id,x.caller_app_environment_id),(x.target_app_id,x.target_app_environment_id))))
    then return false; end if;
    caller:=amux.app_api_scoped_binding(g,c,ce,'caller');
    if apig then
      if not exists(select from amux.app_api_apig_rules r where r.edge_id=edge.id
        and r.reservation_id=(caller->>'reservationId')::uuid) then return false; end if;
      provider:=jsonb_build_object('mode','apig','gatewayEnvironmentId',g,'appEnvironmentId',te);
    else
      provider:=amux.app_api_scoped_binding(g,t,te,'provider');
    end if;
    -- An admitted worker whose peer was frozen lost its binding. Preserve
    -- B1's stale-fence response. A fresh admission still checks policy first.
    if not bind_new and (caller is null or provider is null) then return false; end if;
    facts:=amux.app_api_resolve_environment_edge(edge.actor_id,c,ce,t,te,edge.operation_id,edge.method,edge.path);
    if (facts->>'teamId',facts->>'gatewayEnvironmentId',facts->>'routeId',facts->>'bindingVersion')
       is distinct from (edge.team_id::text,g::text,edge.initial_scope->>'routeId',edge.initial_scope->>'bindingVersion')
      or array(select gateway_environment_id from amux.app_api_scoped_placements where app_id=c and app_environment_id=ce
        intersect select gateway_environment_id from amux.app_api_scoped_placements where app_id=t and app_environment_id=te)
        is distinct from array[g] then return false; end if;
    if caller is null or provider is null then return false; end if;
    facts:=facts||jsonb_build_object('grantActorId',edge.actor_id,'callerIdentity',caller,'providerIdentity',provider);
    if apig then facts:=facts||'{"mode":"apig"}'::jsonb; end if;
    if bind_new then
      batch:=batch||jsonb_build_object(edge.id::text,facts);
    elsif not exists(select from amux.app_api_deploy_scopes d where d.operation_id=o.id and d.edge_id=edge.id
      and (d.app_id,d.environment_id,d.gateway_environment_id,d.actor_id,d.generation,d.binding_revision,
        d.attempt_id,d.begin_hash,d.approved_scope)=(o.app_id,o.environment_id,g,o.actor_id,o.generation,
        o.binding_revision,o.attempt_id,o.begin_hash,facts)) then return false;
    end if;
  end loop;
  if bind_new then
    if origin_id is not null then
      insert into amux.app_api_origin_deployments values(o.id,origin_id,origin_revision);
    end if;
    insert into amux.app_api_deploy_scopes(operation_id,app_id,environment_id,edge_id,gateway_environment_id,
      actor_id,generation,binding_revision,attempt_id,begin_hash,approved_scope)
      select o.id,o.app_id,o.environment_id,key::uuid,(value->>'gatewayEnvironmentId')::uuid,
        o.actor_id,o.generation,o.binding_revision,o.attempt_id,o.begin_hash,value from jsonb_each(batch);
  end if;
  -- A settled failure is replayable even when no grant was revoked.
  -- First-time unrevoked failures still go through the original fence.
  return (o.finished_at is not null and p_failure_digest is not null)
    or revoked=(p_failure_digest is not null);
end $$;
-- The caller receives target environment IDs. Only Cloud API can
-- resolve them to private hosts. Preserve pre-APIG B1 digests byte for byte.
create or replace function amux.app_api_b1_material(p_operation uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare
 o amux.app_environment_operations; m jsonb; b jsonb; k jsonb; item record;
 c jsonb:='[]'; p jsonb:='[]'; h text; targets jsonb; gateways jsonb:='[]';
begin
 select * into strict o from amux.app_environment_operations where id=p_operation and kind='deploy';
 select jsonb_build_object('teamId',a.team_id,'manifest',l.manifest,'manifestDigest',l.manifest_digest,
   'releaseId',l.id,'configRef',d.config_ref) into m
 from amux.app_environment_deployments d join amux.apps a on a.id=o.app_id
 join amux.app_releases l on l.id=d.release_id and l.app_id=o.app_id
 where d.id=o.attempt_id and d.environment_id=o.environment_id and d.generation=o.generation
   and d.actor_id=o.actor_id and d.git_sha=o.source_sha and d.artifact_digest=l.manifest#>>'{artifact,digest}'
   and d.config_ref is not distinct from (o.snapshot->>'configRevision')
   and l.manifest->'source'=o.snapshot->'sourcePin'
   and l.manifest_digest='sha256:'||encode(sha256(convert_to(l.manifest::text,'UTF8')),'hex');
 if m is null then raise exception 'stale_environment_operation' using errcode='55000'; end if;
 for item in
   select s.gateway_environment_id g, s.environment_id=e.caller_app_environment_id is_caller,
     case when s.environment_id=e.caller_app_environment_id then s.approved_scope->'callerIdentity'
       else s.approved_scope->'providerIdentity' end binding,
     coalesce(s.approved_scope->>'mode'='apig',false) apig,
     array_agg(distinct e.target_app_environment_id order by e.target_app_environment_id) destinations
   from amux.app_api_deploy_scopes s join amux.app_api_environment_edges e on e.id=s.edge_id
   where s.operation_id=o.id group by 1,2,3,4 order by 1,2,3,4
 loop
   if item.apig and not item.is_caller then
     if item.binding is distinct from jsonb_build_object('mode','apig','gatewayEnvironmentId',item.g,
       'appEnvironmentId',o.environment_id) then raise exception 'b1_binding_changed' using errcode='55000'; end if;
     gateways:=gateways||jsonb_build_array(item.g);
     continue;
   end if;
   b:=amux.app_api_scoped_binding(item.g,o.app_id,o.environment_id,
     case when item.is_caller then 'caller' else 'provider' end);
   if b is null or b is distinct from item.binding then
     raise exception 'b1_binding_changed' using errcode='55000';
   end if;
   if item.is_caller then
     select jsonb_build_object('id',id,'app_id',app_id,'app_environment_id',app_environment_id,'kind',kind,
       'ciphertext',ciphertext,'encryption_version',encryption_version,'credential_revision',credential_revision,
       'revoked_at',revoked_at) into k from amux.app_secrets where id=(b->>'secretId')::uuid and revoked_at is null
       and app_id=o.app_id and app_environment_id=o.environment_id and credential_revision=(b->>'revision')::integer;
     if item.apig then
       targets:=to_jsonb(item.destinations);
     else
       select jsonb_agg(gateway_host order by gateway_host) into targets from amux.app_api_scoped_placements
         where gateway_environment_id=item.g and app_environment_id=any(item.destinations);
     end if;
     if k is null or jsonb_array_length(targets) is distinct from cardinality(item.destinations)
       then raise exception 'b1_binding_changed' using errcode='55000'; end if;
     c:=c||jsonb_build_array(jsonb_build_object('binding',b,'secret',k,'targets',targets)||
       case when item.apig then '{"mode":"apig"}'::jsonb else '{}'::jsonb end);
   else
     k:=amux.app_api_scoped_public_key(item.g,o.app_id,o.environment_id);
     if k is null or not (k @> jsonb_build_object('keyId',b->'keyId','thumbprint',b->'thumbprint','reservationId',b->'reservationId'))
       then raise exception 'b1_binding_changed' using errcode='55000'; end if;
     p:=p||jsonb_build_array(jsonb_build_object('binding',b,'key',k));
   end if;
 end loop;
 if gateways<>'[]' then
   m:=m||jsonb_build_object('apigTargets',gateways);
   h:='sha256:'||encode(sha256(convert_to(jsonb_build_array(o.id,o.attempt_id,c,p,gateways)::text,'UTF8')),'hex');
 elsif c<>'[]' or p<>'[]' then
   h:='sha256:'||encode(sha256(convert_to(jsonb_build_array(o.id,o.attempt_id,c,p)::text,'UTF8')),'hex');
 end if;
 select jsonb_build_object('id',s.id,'app_id',s.app_id,'app_environment_id',s.app_environment_id,
   'kind',s.kind,'ciphertext',case when s.credential_revision=pin.credential_revision then s.ciphertext
     else s.previous_origin_ciphertext end,'encryption_version',s.encryption_version,
   'credential_revision',pin.credential_revision,'revoked_at',s.revoked_at) into k
 from amux.app_api_origin_deployments pin join amux.app_secrets s
   on s.id=pin.secret_id and (s.credential_revision=pin.credential_revision or
      (s.previous_origin_revision=pin.credential_revision and exists(select from amux.app_environments
        where id=o.environment_id and current_deployment_id=o.attempt_id)))
 where pin.operation_id=o.id and s.app_id=o.app_id and s.app_environment_id=o.environment_id
   and s.kind='app_api_origin_key' and s.revoked_at is null and s.encryption_version=2;
 if k is not null then
   m:=m||jsonb_build_object('originSecret',k);
   h:='sha256:'||encode(sha256(convert_to(jsonb_build_array(o.id,o.attempt_id,h,k->'id',
     k->'credential_revision')::text,'UTF8')),'hex');
 elsif exists(select from amux.app_api_origin_deployments where operation_id=o.id) then
   -- The prior runtime stays in service during rotation. A pending key
   -- must never be projected as evidence for that prior attempt.
   return null;
 end if;
 return m||jsonb_build_object('identityDigest',h,'callers',c,'providers',p);
end $$;
