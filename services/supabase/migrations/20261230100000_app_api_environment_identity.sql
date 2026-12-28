-- Keep A1's fixed-environment writers and App-wide readers in their existing
-- namespace. Only Apps free of legacy gateway dependencies may start staging.
-- No copies of legacy rows, secret material or live gateway readiness.
create table amux.app_api_environment_identities (
  environment_id uuid not null references amux.app_api_environments(id),
  app_id uuid not null, app_environment_id uuid not null,
  role text not null check(role in ('caller','provider')),
  reservation_id uuid not null unique default gen_random_uuid(),
  version integer not null default 1 check(version>0),
  revision integer not null default 1 check(revision>0),
  state text not null default 'waiting_deploy' check(state in ('waiting_deploy','suspended')),
  secret_id uuid unique, secret_kind text,
  key_id text check(length(key_id) between 1 and 100),
  thumbprint text check(thumbprint ~ '^[A-Za-z0-9_-]{43}$'),
  updated_at timestamptz not null default clock_timestamp(),
  primary key(environment_id,app_id,app_environment_id,role),
  foreign key(app_id,app_environment_id) references amux.app_environments(app_id,id),
  foreign key(secret_id,app_id,app_environment_id,secret_kind)
    references amux.app_secrets(id,app_id,app_environment_id,kind) on delete restrict,
  unique(environment_id,key_id),
  unique(thumbprint),
  check(case role when 'caller' then
      secret_id is not null and secret_kind is not null and key_id is null and thumbprint is null
      and secret_kind='app_api_caller:'||environment_id::text||':'||app_id::text||':v1'
    else secret_id is null and secret_kind is null and key_id is not null and thumbprint is not null end)
);
alter table amux.app_api_environment_identities enable row level security;
revoke all on amux.app_api_environment_identities from public,anon,authenticated,service_role;

create function amux.guard_app_api_environment_identity() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  -- No rotation or reactivation via UPSERT. Keep withdrawn reservations until
  -- a verified cleanup path is available.
  if tg_op='DELETE' then raise exception 'immutable_identity' using errcode='23514'; end if;
  if tg_op='UPDATE' then
    if old.state='suspended' or new.state<>'suspended' or
       (to_jsonb(old)-'state') is distinct from (to_jsonb(new)-'state') then
      raise exception 'immutable_identity' using errcode='23514';
    end if;
    perform amux.bump_environment_bindings(array[old.app_id],old.app_environment_id);
    new.version:=old.version+1;
    new.updated_at:=clock_timestamp();
    return new;
  end if;
  perform amux.lock_environment_snapshots(array[new.app_id],array[new.app_environment_id]);
  if not exists(select from amux.app_secret_mode where singleton and enabled)
     or not exists(select from amux.apps where id=new.app_id and
       (multi_environment_enabled_at is not null or new.app_environment_id=amux.initial_app_environment(new.app_id)))
     or exists(select from amux.app_lifecycle_operations where app_id=new.app_id
       and kind in ('delete','undeploy') and status<>'succeeded')
     or exists(select from amux.app_environment_operations where environment_id=new.app_environment_id
       and kind='undeploy' and finished_at is null)
     or not exists(select from amux.app_environment_migrations where app_id=new.app_id and phase='active')
     or not exists(select from amux.app_environments where id=new.app_environment_id and lifecycle='active' and not frozen)
     or not exists(select from amux.app_api_gateway_candidates where
       (app_id,app_environment_id,gateway_environment_id)=(new.app_id,new.app_environment_id,new.environment_id))
     or new.version<>1 or new.state<>'waiting_deploy'
     or exists(select from amux.environment_gateway_dependencies where app_id=new.app_id)
  then raise exception 'identity_scope_mismatch' using errcode='23514'; end if;
  if new.role='caller' then
    perform from amux.app_secrets s where (s.id,s.app_id,s.app_environment_id,s.kind,s.credential_revision)
      =(new.secret_id,new.app_id,new.app_environment_id,new.secret_kind,new.revision)
      and s.encryption_version=2 and s.revoked_at is null for share nowait;
    if not found then raise exception 'identity_secret_mismatch' using errcode='23514'; end if;
  end if;
  return new;
end $$;
create trigger guard_environment_identity before insert or update or delete on amux.app_api_environment_identities
  for each row execute function amux.guard_app_api_environment_identity();
revoke all on function amux.guard_app_api_environment_identity() from public,anon,authenticated,service_role;

-- Internal metadata only. The caller must separately lock both snapshots,
-- authorize the operation and match fresh deployment and gateway evidence.
create function amux.app_api_environment_identity(gateway uuid,app uuid,env uuid,role text)
returns amux.app_api_enrollments language plpgsql strict stable set search_path=pg_catalog as $$
declare n amux.app_api_enrollments; c amux.app_api_callers; multi boolean;
begin
  select a.team_id,a.multi_environment_enabled_at is not null into n.team_id,multi
    from amux.apps a join amux.app_environments e on e.app_id=a.id
    where a.id=app and e.id=env and e.lifecycle='active' and not e.frozen;
  if not found then return null; end if;
  if exists(select from amux.app_environment_operations where environment_id=env
    and kind='undeploy' and finished_at is null) then return null; end if;
  if multi or exists(select from amux.app_api_environment_identities where app_id=app) then
    if exists(select from amux.environment_gateway_dependencies where app_id=app) then return null; end if;
    select i.environment_id,i.app_id,i.app_environment_id,i.role,i.reservation_id,
           i.version,i.revision,i.state,i.thumbprint,i.updated_at
      into n.environment_id,n.app_id,n.app_environment_id,n.role,n.reservation_id,
           n.version,n.revision,n.state,n.thumbprint,n.updated_at
      from amux.app_api_environment_identities i
      where (i.environment_id,i.app_id,i.app_environment_id,i.role)=($1,$2,$3,$4)
        and exists(select from amux.app_api_gateway_candidates where
          (app_id,app_environment_id,gateway_environment_id)=(app,env,gateway))
        and i.state='waiting_deploy' and exists(select from amux.app_secret_mode where singleton and enabled)
        and (i.role='provider' or exists(select from amux.app_secrets s
          where (s.id,s.app_id,s.app_environment_id,s.kind,s.credential_revision)
            =(i.secret_id,i.app_id,i.app_environment_id,i.secret_kind,i.revision)
            and s.encryption_version=2 and s.revoked_at is null));
    if not found then return null; end if;
    return n;
  end if;

  if env is distinct from amux.initial_app_environment(app)
     or not exists(select from amux.app_environment_gateways
       where (app_id,app_environment_id,gateway_environment_id)=(app,env,gateway))
  then return null; end if;
  select * into n from amux.app_api_enrollments l
    where (l.environment_id,l.app_id,l.app_environment_id,l.role)=($1,$2,$3,$4)
      and l.state in ('waiting_projection','waiting_deploy','verifying','ready');
  if not found then return null; end if;
  if n.role='caller' then
    select * into c from amux.app_api_callers
      where (environment_id,app_id,app_environment_id,credential_revision)=(gateway,app,env,n.revision);
    if not found or c.secret_id is null then return null; end if;
    begin
      perform amux.app_api_bound_secret(c);
    exception when check_violation then return null;
    end;
  elsif not exists(select from amux.app_api_signing_keys
    where (environment_id,app_id,app_environment_id,revision)=(gateway,app,env,n.revision))
  then return null; end if;
  return n;
end $$;
revoke all on function amux.app_api_environment_identity(uuid,uuid,uuid,text) from public,anon,authenticated,service_role;

-- A trusted worker supplies references only. One slot per role is its own
-- idempotency key. INSERT runs the guard even on retry (including revocation).
create function amux.app_api_stage_environment_identity(
  p_gateway uuid,p_app uuid,p_env uuid,p_role text,p_secret_id uuid,p_key_id text,p_thumbprint text
) returns uuid language plpgsql security definer set search_path=pg_catalog as $$
declare rid uuid;
begin
  perform amux.lock_environment_snapshots(array[p_app],array[p_env]);
  insert into amux.app_api_environment_identities(
    environment_id,app_id,app_environment_id,role,secret_id,secret_kind,key_id,thumbprint)
  values(p_gateway,p_app,p_env,p_role,p_secret_id,
    case when p_role='caller' then 'app_api_caller:'||p_gateway::text||':'||p_app::text||':v1' end,
    p_key_id,p_thumbprint)
  on conflict do nothing returning reservation_id into rid;
  if rid is null then
    select reservation_id into rid from amux.app_api_environment_identities
    where (environment_id,app_id,app_environment_id,role)=(p_gateway,p_app,p_env,p_role)
      and (secret_id,key_id,thumbprint) is not distinct from (p_secret_id,p_key_id,p_thumbprint)
      and state='waiting_deploy';
    if not found then raise exception 'identity_conflict' using errcode='PT409'; end if;
  end if;
  return rid;
end $$;
revoke all on function amux.app_api_stage_environment_identity(uuid,uuid,uuid,text,uuid,text,text)
  from public,anon,authenticated,service_role;
grant execute on function amux.app_api_stage_environment_identity(uuid,uuid,uuid,text,uuid,text,text)
  to service_role;

-- Finish only after the B1 worker verified its withdrawal checkpoints. A2
-- owns secret invalidation. Retain the references pending gateway cleanup.
create function amux.app_api_suspend_environment_identities() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  update amux.app_api_environment_identities set state='suspended'
    where app_id=new.app_id and app_environment_id=new.environment_id and state<>'suspended';
  return new;
end $$;
create trigger suspend_environment_identities after update of state on amux.app_environment_operations
  for each row when (new.kind='undeploy' and new.state='succeeded' and old.state<>'succeeded')
  execute function amux.app_api_suspend_environment_identities();
revoke all on function amux.app_api_suspend_environment_identities() from public,anon,authenticated,service_role;

-- B1's binding_access trigger takes the app lock before these AFTER guards.
-- Once the first scoped reservation exists, never create a second legacy identity.
create function amux.guard_api_identity_namespace() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from amux.app_api_environment_identities where app_id=(to_jsonb(new)->>tg_argv[0])::uuid)
    then raise exception 'api_identity_namespace_conflict' using errcode='23514'; end if;
  return new;
end $$;
revoke all on function amux.guard_api_identity_namespace() from public,anon,authenticated,service_role;
create trigger check_identity_namespace after insert or update of app_id on amux.app_api_enrollments
  for each row execute function amux.guard_api_identity_namespace('app_id');
create trigger check_identity_namespace after insert or update of app_id on amux.app_api_callers
  for each row execute function amux.guard_api_identity_namespace('app_id');
create trigger check_identity_namespace after insert or update of app_id on amux.app_api_signing_keys
  for each row execute function amux.guard_api_identity_namespace('app_id');
create trigger check_identity_namespace after insert or update of target_app_id on amux.app_api_stage_one_routes
  for each row execute function amux.guard_api_identity_namespace('target_app_id');
create trigger check_identity_namespace after insert or update of caller_app_id on amux.app_api_stage_one_route_callers
  for each row execute function amux.guard_api_identity_namespace('caller_app_id');

-- B1 cannot retire caller credentials. Require the owner's A2 withdrawal
-- before any external cleanup begins, never after the function was removed.
create function amux.guard_api_uninstall() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from amux.app_secrets where app_id=new.app_id and app_environment_id=new.environment_id
    and starts_with(kind,'app_api_caller:') and revoked_at is null)
    then raise exception 'api_withdrawal_required' using errcode='55000'; end if;
  return new;
end $$;
revoke all on function amux.guard_api_uninstall() from public,anon,authenticated,service_role;
create trigger api_uninstall_guard before insert on amux.app_environment_operations
  for each row when (new.kind='undeploy') execute function amux.guard_api_uninstall();

-- A1 cannot retire scoped identities. A retained reservation also pins its
-- environment FK during whole-app purge. Fail before any external work.
create function amux.guard_api_retained_references() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from amux.app_api_environment_identities i where i.app_id=new.app_id
      and (new.environment_id is null or new.environment_id=i.app_environment_id)) then
    raise exception 'api_withdrawal_required' using errcode=case
      when tg_table_name='app_recycle_batches' then 'PT409' else '55000' end;
  end if;
  return new;
end $$;
revoke all on function amux.guard_api_retained_references() from public,anon,authenticated,service_role;
create trigger api_legacy_cleanup after insert on amux.app_lifecycle_operations
  for each row when (new.kind in ('undeploy','delete')) execute function amux.guard_api_retained_references();
create trigger api_recycle_guard before insert or update of state on amux.app_recycle_batches
  for each row when (new.state in ('recycled','purging')) execute function amux.guard_api_retained_references();
