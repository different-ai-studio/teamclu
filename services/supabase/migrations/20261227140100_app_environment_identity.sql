-- A1 expansion only. No legacy app is registered or switched by this migration.
create function amux.new_environment_code() returns text
language sql volatile set search_path = pg_catalog as $$
  -- Take five bits per random byte, skipping UUID version and variant bytes.
  with sample as (select uuid_send(gen_random_uuid()) as bytes)
  select 'e-' || string_agg(substr('0123456789abcdefghjkmnpqrstvwxyz',
      (get_byte(bytes,i) & 31) + 1, 1), '' order by i)
    from sample, generate_series(0,13) as i where i not in (6,8)
$$;

create table amux.app_environments (
  id uuid primary key default gen_random_uuid(),
  app_id uuid not null references amux.apps(id) on delete cascade,
  name text not null check (btrim(name) <> ''),
  code text not null default amux.new_environment_code()
    check (code ~ '^e-[0123456789abcdefghjkmnpqrstvwxyz]{12}$'),
  branch text check (btrim(branch) <> ''), -- unknown / local-only stays null
  binding_revision bigint not null default 0 check (binding_revision >= 0),
  lifecycle text not null default 'active' check (btrim(lifecycle) <> ''),
  generation bigint not null default 0 check (generation >= 0),
  desired_config_ref text,
  current_deployment_id uuid,
  latest_attempt_id uuid,
  created_at timestamptz not null default now(),
  unique (app_id,id),
  unique (app_id,name),
  unique (code)
);

-- Preserve the existing client column set. A table-level grant would also
-- authorize a creator to change both pointers through the old update policy.
do $$
declare cols text;
begin
  select string_agg(quote_ident(attname), ', ' order by attnum) into cols
    from pg_attribute where attrelid='amux.apps'::regclass and attnum>0 and not attisdropped;
  revoke insert, update on amux.apps from authenticated;
  execute format('grant insert (%s), update (%s) on amux.apps to authenticated',cols,cols);
end
$$;

alter table amux.apps
  add column default_environment_id uuid,
  add column default_work_environment_id uuid,
  add column multi_environment_enabled_at timestamptz,
  add foreign key (id,default_environment_id) references amux.app_environments(app_id,id),
  add foreign key (id,default_work_environment_id) references amux.app_environments(app_id,id);

create table amux.app_environment_migrations (
  app_id uuid primary key references amux.apps(id) on delete cascade,
  initial_environment_id uuid not null,
  source_revision text not null check (btrim(source_revision) <> ''),
  phase text not null default 'legacy' check (phase in ('legacy','shadow','active')),
  checkpoint jsonb not null default '{}' check (jsonb_typeof(checkpoint)='object'),
  cutover_generation bigint not null default 0 check (cutover_generation >= 0),
  foreign key (app_id,initial_environment_id) references amux.app_environments(app_id,id)
);

create function amux.initial_app_environment(p_app_id uuid) returns uuid
language sql stable set search_path = pg_catalog as $$
  select initial_environment_id from amux.app_environment_migrations where app_id=p_app_id
$$;

create function amux.guard_environment_identity() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if tg_table_name = 'app_environments' then
    if (new.id,new.app_id,new.code) is distinct from (old.id,old.app_id,old.code) then
      raise exception 'immutable environment identity' using errcode='23514';
    end if;
  elsif tg_op = 'DELETE' then
    -- ON DELETE CASCADE runs after the owning app is gone.
    if exists (select from amux.apps where id=old.app_id) then
      raise exception 'initial mapping must survive the app lifetime' using errcode='23514';
    end if;
  elsif (new.app_id,new.initial_environment_id) is distinct from (old.app_id,old.initial_environment_id) then
    raise exception 'immutable initial mapping' using errcode='23514';
  end if;
  return new;
end
$$;
create trigger environment_identity before update on amux.app_environments
  for each row execute function amux.guard_environment_identity();
create trigger initial_mapping_identity after update or delete on amux.app_environment_migrations
  for each row execute function amux.guard_environment_identity();

-- Shared pools may have multiple owners, but a namespace cannot be both
-- exclusive and shared. Exclusion handles concurrent mixed-mode inserts.
create extension if not exists btree_gist with schema extensions;
create table amux.app_environment_bindings (
  id uuid primary key default gen_random_uuid(),
  environment_id uuid not null references amux.app_environments(id) on delete cascade,
  purpose text not null check (btrim(purpose) <> ''),
  account_id text not null check (btrim(account_id) <> ''),
  region text not null,
  resource_locator text not null check (btrim(resource_locator) <> ''),
  subpath text not null default '',
  is_exclusive boolean not null default true,
  infra_profile text, -- preserve a null legacy profile
  manager text,
  external_id text,
  credential_ref text,
  generation bigint not null default 0 check (generation >= 0),
  unique (environment_id,purpose,account_id,region,resource_locator,subpath),
  exclude using gist (account_id with =, region with =, resource_locator with =,
                      subpath with =, is_exclusive with <>)
);
-- Locators include resource kind. Changing a logical purpose cannot confer
-- ownership of the same physical namespace.
create unique index app_environment_exclusive_binding on amux.app_environment_bindings
  (account_id,region,resource_locator,subpath) where is_exclusive;

create table amux.app_environment_deployments (
  id uuid primary key default gen_random_uuid(),
  environment_id uuid not null references amux.app_environments(id) on delete cascade,
  source_ref text,
  git_sha text,
  artifact_digest text,
  version text,
  config_ref text,
  recoverable boolean not null default false,
  actor_id uuid,
  idempotency_key text,
  generation bigint not null default 0 check (generation >= 0),
  status text not null check (status in ('pending','running','succeeded','failed','cancelled')),
  error_code text,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  verified_at timestamptz,
  verified_id uuid generated always as
    (case when status='succeeded' and verified_at is not null then id end) stored,
  unique (environment_id,idempotency_key),
  unique (environment_id,id),
  unique (environment_id,verified_id)
);
-- NO ACTION checks at statement end allow deleting the entire app graph,
-- but never deleting an individual deployment while a pointer references it.
alter table amux.app_environments
  add foreign key (id,current_deployment_id) references amux.app_environment_deployments(environment_id,verified_id),
  add foreign key (id,latest_attempt_id) references amux.app_environment_deployments(environment_id,id);

-- Shared insertion primitive for subsequent migration / creation transactions.
-- The unique index arbitrates concurrent claims. Name and other errors escape.
create function amux.insert_app_environment(p_app_id uuid,p_name text,p_branch text) returns uuid
language plpgsql set search_path = pg_catalog as $$
declare env_id uuid;
begin
  for attempt in 1..8 loop
    insert into amux.app_environments(app_id,name,branch) values (p_app_id,p_name,p_branch)
      on conflict (code) do nothing returning id into env_id;
    if found then return env_id; end if;
  end loop;
  raise exception 'environment code allocation exhausted' using errcode='23505';
end
$$;

alter table amux.app_environments enable row level security;
alter table amux.app_environment_migrations enable row level security;
alter table amux.app_environment_bindings enable row level security;
alter table amux.app_environment_deployments enable row level security;

revoke all on amux.app_environments, amux.app_environment_migrations,
  amux.app_environment_bindings, amux.app_environment_deployments from public, anon, authenticated, service_role;
grant select,insert,update,delete on amux.app_environments, amux.app_environment_migrations,
  amux.app_environment_bindings, amux.app_environment_deployments to service_role;
grant select on amux.app_environments to authenticated;
create policy environments_visible_to_app_users on amux.app_environments
  for select to authenticated using (app_id in (select app_id from amux.caller_apps() where level is not null));

revoke all on function amux.guard_environment_identity(), amux.new_environment_code(),
  amux.initial_app_environment(uuid), amux.insert_app_environment(uuid,text,text) from public, anon, authenticated;
grant execute on function amux.new_environment_code(), amux.initial_app_environment(uuid),
  amux.insert_app_environment(uuid,text,text) to service_role;
