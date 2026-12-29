-- A2 compatibility window. The manual cutover replaces the V1 writer guard
-- and old (app_id, kind) key together, after draining legacy writers.
create table amux.app_secret_mode (
  singleton boolean primary key default true check (singleton),
  enabled boolean not null default false
);
insert into amux.app_secret_mode default values;
alter table amux.app_secret_mode enable row level security;
revoke all on amux.app_secret_mode from public, anon, authenticated, service_role;
grant select on amux.app_secret_mode to service_role;
revoke all on amux.app_secrets from public, anon, authenticated;

alter table amux.app_secrets
  add column id uuid not null default gen_random_uuid() unique,
  add column app_environment_id uuid,
  add column encryption_version smallint not null default 1 check (encryption_version in (1,2)),
  add column credential_revision integer not null default 1 check (credential_revision > 0),
  add column revoked_at timestamptz,
  add foreign key (app_id,app_environment_id) references amux.app_environments(app_id,id),
  add unique (id,app_id,app_environment_id,kind);

alter table amux.app_api_callers
  add column secret_id uuid,
  add constraint app_api_caller_secret_fk foreign key (secret_id,app_id,app_environment_id,secret_kind)
    references amux.app_secrets(id,app_id,app_environment_id,kind)
    on delete no action deferrable initially immediate;

-- Unknown V1 kinds survive unclassified. Never infer scope from a prefix,
-- the mutable default, or the gateway's UUID.
create function amux.is_environment_secret(p_app uuid,p_kind text) returns boolean
language sql immutable strict set search_path=pg_catalog as $$
  select p_kind in ('database_password','storage_token','action_token','cron_signing_key')
    or p_kind ~ ('^app_api_caller:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}:'||p_app::text||':v1$')
$$;

create function amux.bind_legacy_app_secret() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare fixed uuid;
begin
  if (select enabled from amux.app_secret_mode) is distinct from false
     or new.encryption_version is distinct from 1 or new.credential_revision is distinct from 1 then
    raise exception 'invalid_legacy_secret_version' using errcode='23514';
  end if;
  if tg_op='UPDATE' and (
      (new.id,new.app_id,new.kind) is distinct from (old.id,old.app_id,old.kind)
      or (old.app_environment_id is not null and new.app_environment_id is distinct from old.app_environment_id)
      or (old.revoked_at is not null and (new.revoked_at,new.ciphertext) is distinct from (old.revoked_at,old.ciphertext))
  ) then
    raise exception 'immutable_secret_identity' using errcode='23514';
  end if;
  if amux.is_environment_secret(new.app_id,new.kind) then
    fixed:=amux.initial_app_environment(new.app_id);
  end if;
  if new.app_environment_id is not null and new.app_environment_id is distinct from fixed then
    raise exception 'secret_environment_mismatch' using errcode='23514';
  end if;
  new.app_environment_id:=fixed;
  return new;
end $$;
create trigger bind_legacy_app_secret before insert or update on amux.app_secrets
  for each row execute function amux.bind_legacy_app_secret();

-- Alphabetically after A1 bind_api_environment. A1 staging can precede
-- backfill. Fill a missing V1 binding in the same transaction. Before A1,
-- MATCH SIMPLE skips the nullable tuple, so validate the ID explicitly too.
create function amux.bind_caller_secret() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare sid uuid;
begin
  if tg_op='UPDATE' and old.secret_id is not null and new.secret_id is distinct from old.secret_id then
    raise exception 'immutable_caller_secret' using errcode='23514';
  end if;
  if new.app_environment_id is not null then
    update amux.app_secrets set app_environment_id=new.app_environment_id
      where app_id=new.app_id and kind=new.secret_kind and app_environment_id is null
        and encryption_version=1;
  end if;
  select id into sid from amux.app_secrets
    where app_id=new.app_id and kind=new.secret_kind and credential_revision=new.credential_revision
      and app_environment_id is not distinct from new.app_environment_id
    for key share;
  if sid is null or (new.secret_id is not null and new.secret_id<>sid) then
    raise exception 'caller_secret_mismatch' using errcode='23514';
  end if;
  new.secret_id:=sid;
  return new;
end $$;
create trigger bind_caller_secret before insert or update on amux.app_api_callers
  for each row execute function amux.bind_caller_secret();

-- The original CASCADE can remove the child before NO ACTION checks it.
-- Reject that cascade at the child, including for unbound callers. Deleting
-- the owning app removes the parent app first. Gateway cleanup leaves the
-- secret present. Retire this guard with the old FK at manual cutover.
create function amux.guard_caller_secret_cascade() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from amux.apps where id=old.app_id)
     and not exists(select from amux.app_secrets where id=old.secret_id) then
    raise exception 'caller_secret_in_use' using errcode='23503';
  end if;
  return old;
end $$;
create trigger guard_caller_secret_cascade before delete on amux.app_api_callers
  for each row execute function amux.guard_caller_secret_cascade();

create function amux.backfill_app_secret_bindings() returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare binding record;
begin
  -- Follow the legacy writer's Caller -> Secret lock order. A1 fills the
  -- fixed environment, then bind_caller_secret binds its secret. Never
  -- rescan for new callers after acquiring the remaining secret locks.
  for binding in
    select c.id,s.id as secret_id
      from amux.app_api_callers c
      join amux.app_secrets s on s.app_id=c.app_id and s.kind=c.secret_kind
      where c.secret_id is null
         or (c.app_environment_id is null and amux.initial_app_environment(c.app_id) is not null)
      order by c.id for update of c
  loop
    update amux.app_api_callers set secret_id=binding.secret_id where id=binding.id;
  end loop;
  update amux.app_secrets s set app_environment_id=m.initial_environment_id
    from amux.app_environment_migrations m
    where s.app_id=m.app_id and s.app_environment_id is null and s.encryption_version=1
      and amux.is_environment_secret(s.app_id,s.kind);
end $$;

revoke all on function amux.is_environment_secret(uuid,text),amux.bind_legacy_app_secret(),
  amux.bind_caller_secret(),amux.guard_caller_secret_cascade(),amux.backfill_app_secret_bindings()
  from public, anon, authenticated;
grant execute on function amux.backfill_app_secret_bindings() to service_role;
select amux.backfill_app_secret_bindings();
