-- A single deployment-wide switch for createApp (including imports and
-- Local Only) and app_copy_publish. Enable only after resource + auth rollout.
create table amux.app_environment_creation (
  singleton boolean primary key default true check (singleton),
  enabled boolean not null default false
);
insert into amux.app_environment_creation default values;
alter table amux.app_environment_creation enable row level security;
revoke all on amux.app_environment_creation from public,anon,authenticated,service_role;
grant select,update(enabled) on amux.app_environment_creation to service_role;

alter table amux.apps drop constraint apps_function_naming_mode_check,
  add constraint apps_function_naming_mode_check
    check (function_naming_mode in ('legacy','app_code','environment_code'));
comment on column amux.apps.function_naming_mode is
  'Immutable provider identity. Only the server creation gate can assign environment_code.';

-- The existing caller-scoped INSERT still passes RLS. Reject explicit new mode
-- even when enabled. Neither a legacy writer nor an omitted mode can opt out.
create function amux.choose_initial_environment_mode() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if new.function_naming_mode='environment_code' then
    raise exception 'server-controlled naming mode' using errcode='42501';
  end if;
  if (select enabled from amux.app_environment_creation where singleton for share) then
    new.function_naming_mode:='environment_code';
  end if;
  return new;
end $$;

create function amux.create_initial_environment(p_app_id uuid) returns uuid
language plpgsql security definer set search_path=pg_catalog as $$
declare initial_id uuid;
begin
  perform from amux.apps where id=p_app_id and function_naming_mode='environment_code' for update;
  if not found then
    raise exception 'initial environment requires new naming mode' using errcode='55000';
  end if;
  initial_id:=amux.initial_app_environment(p_app_id);
  if initial_id is not null then return initial_id; end if;

  initial_id:=amux.insert_app_environment(p_app_id,'default',null);
  insert into amux.app_environment_migrations(app_id,initial_environment_id,source_revision,phase)
    values(p_app_id,initial_id,'creation-v1','active');
  update amux.apps set default_environment_id=initial_id,default_work_environment_id=initial_id,
    multi_environment_enabled_at=null where id=p_app_id;
  return initial_id;
end $$;

-- AFTER avoids allocating for ON CONFLICT DO NOTHING and satisfies both
-- foreign keys without deferral. Failure rolls back the entire Copy publish.
create function amux.bind_initial_environment() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform amux.create_initial_environment(new.id);
  return new;
end $$;
revoke all on function amux.choose_initial_environment_mode(), amux.bind_initial_environment(),
  amux.create_initial_environment(uuid) from public,anon,authenticated,service_role;
grant execute on function amux.create_initial_environment(uuid) to service_role;

create trigger choose_initial_environment_mode before insert on amux.apps
  for each row execute function amux.choose_initial_environment_mode();
create trigger bind_initial_environment after insert on amux.apps
  for each row when (new.function_naming_mode='environment_code')
  execute function amux.bind_initial_environment();
