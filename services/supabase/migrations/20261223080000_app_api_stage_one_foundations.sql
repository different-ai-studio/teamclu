-- Stage 1 internal service foundations. No human authorization API or route grants.
-- Ciphertext stays exclusively in existing app_secrets; no plaintext is accepted.
create unique index apps_id_team_stage_one_key on amux.apps(id,team_id);

-- One environment identifies one shared gateway deployment across all teams.
create table amux.app_api_environments (
 id uuid primary key default gen_random_uuid(),
 name text not null check(length(name) between 1 and 100),
 generation bigint not null default 0 check(generation>=0),
 applied_generation bigint not null default 0 check(applied_generation>=0 and applied_generation<=generation),
 unique(name)
);
create table amux.app_api_callers (
 id uuid primary key default gen_random_uuid(), environment_id uuid not null, team_id uuid not null,
 app_id uuid not null, username text not null unique,
 secret_kind text not null, credential_revision integer not null default 1 check(credential_revision=1),
 deployed_revision integer check(deployed_revision=credential_revision), deployed_app_revision text,
 unique(environment_id,app_id),
 foreign key(environment_id) references amux.app_api_environments(id) on delete cascade,
 foreign key(app_id,team_id) references amux.apps(id,team_id) on delete cascade,
 foreign key(app_id,secret_kind) references amux.app_secrets(app_id,kind) on delete cascade,
 check((deployed_revision is null)=(deployed_app_revision is null)),
 check(secret_kind='app_api_caller:'||environment_id::text||':'||app_id::text||':v1')
);
create table amux.app_api_signing_keys (
 environment_id uuid not null, team_id uuid not null, app_id uuid not null,
 key_id text not null check(length(key_id) between 1 and 100),
 public_key_pem text not null check(public_key_pem like '-----BEGIN PUBLIC KEY-----%' and public_key_pem not like '%PRIVATE KEY%'),
 revision integer not null default 1 check(revision=1),
 deployed_revision integer check(deployed_revision=revision), deployed_app_revision text,
 primary key(environment_id,app_id), unique(environment_id,key_id),
 foreign key(environment_id) references amux.app_api_environments(id) on delete cascade,
 foreign key(app_id,team_id) references amux.apps(id,team_id) on delete cascade,
 check((deployed_revision is null)=(deployed_app_revision is null))
);
-- Historical app_id/team_id snapshots intentionally have no live App/team FK.
create table amux.app_api_jobs (
 id uuid primary key default gen_random_uuid(), environment_id uuid not null, team_id uuid not null,
 app_id uuid not null, generation bigint not null check(generation>0),
 state text not null default 'queued' check(state in ('queued','running','succeeded','failed','superseded')),
 lease_token uuid, lease_owner text, lease_until timestamptz,
 error_code text check(error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
 created_at timestamptz not null default now(),
 unique(environment_id,generation), unique(environment_id,id,generation),
 foreign key(environment_id) references amux.app_api_environments(id),
 check((state='running')=(lease_token is not null)),
 check((lease_token is null)=(lease_owner is null) and (lease_token is null)=(lease_until is null))
);
create table amux.app_api_gateway_releases (
 environment_id uuid not null, job_id uuid not null, generation bigint not null,
 snapshot_hash text not null check(snapshot_hash ~ '^[a-f0-9]{64}$'),
 publisher_instance text not null, acknowledged_at timestamptz not null default now(),
 primary key(environment_id,generation),
 foreign key(environment_id,job_id,generation) references amux.app_api_jobs(environment_id,id,generation)
);
create table amux.app_api_audit_events (
 id uuid primary key default gen_random_uuid(), environment_id uuid not null references amux.app_api_environments(id),
 app_id uuid not null, team_id uuid not null,
 event_code text not null check(event_code in ('CALLER_CREATED','CALLER_DEPLOYED','JOB_QUEUED','JOB_SUCCEEDED','JOB_FAILED','APP_INVALIDATED','APP_DELETED')),
 generation bigint, created_at timestamptz not null default now()
);
-- Internal canonical non-secret payloads only; exclude this table from business readers.
create table amux.app_api_idempotency (
 environment_id uuid not null references amux.app_api_environments(id) on delete cascade,
 operation text not null check(operation in ('ensure_caller','enqueue')),
 key text not null check(length(key) between 1 and 200),
 app_id uuid not null references amux.apps(id) on delete cascade,
 payload jsonb not null, result_id uuid not null,
 primary key(environment_id,operation,key),
 check(payload=jsonb_build_object('app_id',app_id))
);

create function amux.app_api_ensure_caller(p_environment_id uuid,p_app_id uuid,p_idempotency_key text,p_ciphertext text)
returns amux.app_api_callers language plpgsql security definer set search_path=pg_catalog,amux as $$
declare e amux.app_api_environments; a amux.apps; c amux.app_api_callers; i amux.app_api_idempotency; cid uuid; sk text;
begin
 select * into a from amux.apps where id=p_app_id for update;
 select * into e from amux.app_api_environments where id=p_environment_id for update;
 if a.id is null or e.id is null then raise exception 'app scope mismatch'; end if;
 select * into i from amux.app_api_idempotency where environment_id=e.id and operation='ensure_caller' and key=p_idempotency_key;
 if found and i.payload<>jsonb_build_object('app_id',p_app_id) then raise exception 'idempotency payload mismatch'; end if;
 select * into c from amux.app_api_callers where environment_id=e.id and app_id=a.id;
 if i.result_id is not null and (c.id is null or c.id<>i.result_id) then raise exception 'idempotency result missing'; end if;
 if c.id is null then
  if p_ciphertext is null or length(p_ciphertext)=0 then raise exception 'ciphertext required'; end if;
  cid:=gen_random_uuid(); sk:='app_api_caller:'||e.id::text||':'||a.id::text||':v1';
  -- Never overwrite an existing secret, even when metadata was removed separately.
  insert into amux.app_secrets(app_id,kind,ciphertext) values(a.id,sk,p_ciphertext);
  insert into amux.app_api_callers(id,environment_id,team_id,app_id,username,secret_kind)
   values(cid,e.id,a.team_id,a.id,'app-'||cid::text,sk) returning * into c;
  insert into amux.app_api_audit_events(environment_id,app_id,team_id,event_code,generation) values(e.id,a.id,a.team_id,'CALLER_CREATED',e.generation);
 end if;
 insert into amux.app_api_idempotency values(e.id,'ensure_caller',p_idempotency_key,a.id,jsonb_build_object('app_id',a.id),c.id) on conflict do nothing;
 return c;
end $$;

create function amux.app_api_ack_caller_deploy(p_environment_id uuid,p_app_id uuid,p_revision integer,p_app_revision text)
returns amux.app_api_callers language plpgsql security definer set search_path=pg_catalog,amux as $$
declare a amux.apps; c amux.app_api_callers;
begin
 select * into a from amux.apps where id=p_app_id for update;
 if a.id is null or a.fc_status is distinct from 'live' or a.fc_endpoint is null or p_app_revision is null or a.deployed_revision is distinct from p_app_revision then raise exception 'deployment mismatch'; end if;
 select * into c from amux.app_api_callers where environment_id=p_environment_id and app_id=p_app_id for update;
 if c.id is null or c.credential_revision is distinct from p_revision then raise exception 'revision mismatch'; end if;
 update amux.app_api_callers set deployed_revision=p_revision,deployed_app_revision=p_app_revision where id=c.id returning * into c;
 insert into amux.app_api_audit_events(environment_id,app_id,team_id,event_code,generation) values(p_environment_id,p_app_id,a.team_id,'CALLER_DEPLOYED',(select generation from amux.app_api_environments where id=p_environment_id));
 return c;
end $$;

create function amux.app_api_enqueue(p_environment_id uuid,p_app_id uuid,p_idempotency_key text)
returns amux.app_api_jobs language plpgsql security definer set search_path=pg_catalog,amux as $$
declare e amux.app_api_environments; a amux.apps; i amux.app_api_idempotency; j amux.app_api_jobs;
begin
 select * into a from amux.apps where id=p_app_id for update;
 select * into e from amux.app_api_environments where id=p_environment_id for update;
 if a.id is null or e.id is null then raise exception 'app scope mismatch'; end if;
 select * into i from amux.app_api_idempotency where environment_id=e.id and operation='enqueue' and key=p_idempotency_key;
 if found then
  if i.payload<>jsonb_build_object('app_id',a.id) then raise exception 'idempotency payload mismatch'; end if;
  select * into strict j from amux.app_api_jobs where id=i.result_id; return j;
 end if;
 update amux.app_api_environments set generation=generation+1 where id=e.id returning * into e;
 update amux.app_api_jobs set state='superseded',lease_token=null,lease_owner=null,lease_until=null where environment_id=e.id and state in ('queued','running');
 insert into amux.app_api_jobs(environment_id,team_id,app_id,generation) values(e.id,a.team_id,a.id,e.generation) returning * into j;
 insert into amux.app_api_idempotency values(e.id,'enqueue',p_idempotency_key,a.id,jsonb_build_object('app_id',a.id),j.id);
 insert into amux.app_api_audit_events(environment_id,app_id,team_id,event_code,generation) values(e.id,a.id,a.team_id,'JOB_QUEUED',e.generation);
 return j;
end $$;

create function amux.app_api_claim(p_environment_id uuid,p_owner text,p_lease_seconds integer)
returns setof amux.app_api_jobs language plpgsql security definer set search_path=pg_catalog,amux as $$
declare e amux.app_api_environments;
begin
 if p_lease_seconds is null or p_lease_seconds not between 1 and 300 or p_owner is null or length(p_owner) not between 1 and 200 then raise exception 'invalid lease'; end if;
 select * into e from amux.app_api_environments where id=p_environment_id for update;
 return query update amux.app_api_jobs set state='running',lease_token=gen_random_uuid(),lease_owner=p_owner,lease_until=clock_timestamp()+make_interval(secs=>p_lease_seconds)
 where environment_id=e.id and generation=e.generation and (state='queued' or (state='running' and lease_until<=clock_timestamp())) returning *;
end $$;

create function amux.app_api_lease_valid(p_environment_id uuid,p_job_id uuid,p_generation bigint,p_lease_token uuid)
returns boolean language sql security definer set search_path=pg_catalog,amux as $$
 select exists(select 1 from amux.app_api_jobs j join amux.app_api_environments e on e.id=j.environment_id
 where e.id=p_environment_id and j.id=p_job_id and e.generation=p_generation and j.generation=p_generation
 and j.state='running' and j.lease_token=p_lease_token and j.lease_until>clock_timestamp());
$$;
create function amux.app_api_renew(p_environment_id uuid,p_job_id uuid,p_generation bigint,p_lease_token uuid,p_lease_seconds integer)
returns boolean language plpgsql security definer set search_path=pg_catalog,amux as $$
begin
 if p_lease_seconds is null or p_lease_seconds not between 1 and 300 then raise exception 'invalid lease'; end if;
 perform 1 from amux.app_api_environments where id=p_environment_id for update;
 perform 1 from amux.app_api_jobs where id=p_job_id and environment_id=p_environment_id for update;
 if not amux.app_api_lease_valid(p_environment_id,p_job_id,p_generation,p_lease_token) then return false; end if;
 update amux.app_api_jobs set lease_until=clock_timestamp()+make_interval(secs=>p_lease_seconds) where id=p_job_id;
 return true;
end $$;
create function amux.app_api_finish(p_environment_id uuid,p_job_id uuid,p_generation bigint,p_lease_token uuid,p_success boolean,p_snapshot_hash text,p_error_code text)
returns boolean language plpgsql security definer set search_path=pg_catalog,amux as $$
declare j amux.app_api_jobs;
begin
 perform 1 from amux.app_api_environments where id=p_environment_id for update;
 select * into j from amux.app_api_jobs where id=p_job_id and environment_id=p_environment_id for update;
 if not amux.app_api_lease_valid(p_environment_id,p_job_id,p_generation,p_lease_token) then return false; end if;
 if p_success is null or (p_success and (p_snapshot_hash is null or p_snapshot_hash !~ '^[a-f0-9]{64}$' or p_error_code is not null))
 or (not p_success and (p_snapshot_hash is not null or p_error_code is null or p_error_code !~ '^[A-Z][A-Z0-9_]{0,63}$')) then raise exception 'invalid completion'; end if;
 if p_success then
  insert into amux.app_api_gateway_releases(environment_id,job_id,generation,snapshot_hash,publisher_instance) values(p_environment_id,j.id,j.generation,p_snapshot_hash,j.lease_owner);
  update amux.app_api_environments set applied_generation=p_generation where id=p_environment_id;
 end if;
 update amux.app_api_jobs set state=case when p_success then 'succeeded' else 'failed' end,error_code=p_error_code,lease_token=null,lease_owner=null,lease_until=null where id=j.id;
 insert into amux.app_api_audit_events(environment_id,app_id,team_id,event_code,generation) values(p_environment_id,j.app_id,j.team_id,case when p_success then 'JOB_SUCCEEDED' else 'JOB_FAILED' end,p_generation);
 return true;
end $$;

-- Lifecycle invalidation is additive to the current uninstall guard/permissions.
-- app_code, caller_app_access and existing App lifecycle RPCs are untouched.
create function amux.app_api_invalidate_app() returns trigger language plpgsql security definer set search_path=pg_catalog,amux as $$
declare eid uuid; invalidated_generation bigint;
begin
 if TG_OP='UPDATE' then
  if new.fc_status is not distinct from old.fc_status and new.fc_endpoint is not distinct from old.fc_endpoint and new.deployed_revision is not distinct from old.deployed_revision then return new; end if;
 end if;
 -- Include jobs even if this app has no caller/key metadata. Lock environments in order.
 for eid in select e.id from amux.app_api_environments e where e.id in (
  select environment_id from amux.app_api_callers where app_id=old.id union
  select environment_id from amux.app_api_signing_keys where app_id=old.id union
  select environment_id from amux.app_api_jobs where app_id=old.id
 ) order by e.id for update loop
  update amux.app_api_environments set generation=generation+1 where id=eid returning generation into invalidated_generation;
  update amux.app_api_jobs set state='superseded',lease_token=null,lease_owner=null,lease_until=null where environment_id=eid and state in ('queued','running');
  update amux.app_api_callers set deployed_revision=null,deployed_app_revision=null where environment_id=eid and app_id=old.id;
  update amux.app_api_signing_keys set deployed_revision=null,deployed_app_revision=null where environment_id=eid and app_id=old.id;
  insert into amux.app_api_audit_events(environment_id,app_id,team_id,event_code,generation) values(eid,old.id,old.team_id,case when TG_OP='DELETE' then 'APP_DELETED' else 'APP_INVALIDATED' end,invalidated_generation);
 end loop;
 if TG_OP='DELETE' then return old; end if; return new;
end $$;
-- AFTER sees deployed_revision changes made by existing BEFORE git_commit_sha trigger.
create trigger app_api_app_lifecycle after update on amux.apps for each row execute function amux.app_api_invalidate_app();
create trigger app_api_app_delete before delete on amux.apps for each row execute function amux.app_api_invalidate_app();

-- Revision 1 means no key identity/material replacement, including owner writes.
create function amux.app_api_guard_key_identity() returns trigger language plpgsql security definer set search_path=pg_catalog,amux as $$
begin
 if row(new.environment_id,new.team_id,new.app_id,new.key_id,new.public_key_pem,new.revision)
  is distinct from row(old.environment_id,old.team_id,old.app_id,old.key_id,old.public_key_pem,old.revision) then
  raise exception 'v1 signing key identity and material are immutable';
 end if;
 return new;
end $$;
create trigger app_api_signing_key_immutable before update on amux.app_api_signing_keys for each row execute function amux.app_api_guard_key_identity();

-- No client RLS policy. Service-role writes use scoped definer RPCs.
do $$ declare t text; f regprocedure; begin
 foreach t in array array['app_api_environments','app_api_callers','app_api_signing_keys','app_api_jobs','app_api_gateway_releases','app_api_audit_events','app_api_idempotency'] loop
  execute format('alter table amux.%I enable row level security',t);
  execute format('revoke all on amux.%I from public,anon,authenticated,service_role',t);
  execute format('grant select on amux.%I to service_role',t);
 end loop;
 for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='amux' and p.proname in ('app_api_ensure_caller','app_api_ack_caller_deploy','app_api_enqueue','app_api_claim','app_api_lease_valid','app_api_renew','app_api_finish','app_api_invalidate_app','app_api_guard_key_identity') loop
  execute format('revoke all on function %s from public,anon,authenticated,service_role',f);
  if f::text not like '%app_api_invalidate_app%' and f::text not like '%app_api_guard_key_identity%' then execute format('grant execute on function %s to service_role',f); end if;
 end loop;
end $$;
grant insert(id,name) on amux.app_api_environments to service_role;
grant insert(environment_id,team_id,app_id,key_id,public_key_pem),update(deployed_revision,deployed_app_revision) on amux.app_api_signing_keys to service_role;
comment on table amux.app_api_environments is 'ops-mcp-reader: business';
comment on table amux.app_api_gateway_releases is 'ops-mcp-reader: business';
comment on table amux.app_api_audit_events is 'ops-mcp-reader: business';
-- Callers/idempotency and job lease tokens are intentionally not classified business.
-- Public-key-only metadata is business data; private signing keys never enter SQL.
comment on table amux.app_api_signing_keys is 'ops-mcp-reader: business';
do $$ begin
 if to_regprocedure('ops_mcp_reader_admin.reconcile_business_reads()') is not null then
  perform ops_mcp_reader_admin.reconcile_business_reads();
 end if;
end $$;
