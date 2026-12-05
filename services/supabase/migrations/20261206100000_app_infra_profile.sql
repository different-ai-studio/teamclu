-- App platform: which cloud account an app lives in.
--
-- services/fc/src/lib/app-platform/infra.ts. A deployment can configure more
-- than one cloud account for apps (APPS_INFRA_PROFILES); this column records,
-- per app, the one its function / artifact / files / database schema are in.
-- NULL is the deployment's default account, so every existing row is already
-- correct and nothing is backfilled.
--
-- Only the platform writes it. FC places an app's FIRST deploy in its org's
-- profile (APPS_INFRA_ORG_PROFILES) and a relocation moves an app between
-- profiles, both with the service role. A client that could set it would
-- deploy into another tenant's cloud account, so the column is guarded below
-- for every role that reaches the table through PostgREST.
--
-- The lifecycle snapshot carries it too: an undeploy or delete is cleaned up
-- by a background tick from the snapshot alone, and must remove the resources
-- from the account they are in.
--
-- Idempotent. Rollback: drop the two triggers and functions, the constraint and
-- the column (FC images from before this change never read it; an image that
-- reads it needs the column, so roll the image back first).

alter table amux.apps add column if not exists infra_profile text;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'apps_infra_profile_check' and conrelid = 'amux.apps'::regclass) then
    alter table amux.apps add constraint apps_infra_profile_check
      check (infra_profile is null or (infra_profile ~ '^[a-z][a-z0-9-]{0,31}$' and infra_profile <> 'default'));
  end if;
end $$;

comment on column amux.apps.infra_profile is
  'Cloud account (FC infra profile, APPS_INFRA_PROFILES) the app''s resources are in; NULL = the deployment default. Written only by the platform.';

-- ── Guard: clients cannot place or move an app ────────────────────────────

create or replace function amux.guard_app_infra_profile() returns trigger
language plpgsql set search_path = amux, pg_temp as $$
begin
  if current_user in ('anon', 'authenticated') then
    if tg_op = 'INSERT' and new.infra_profile is not null then
      raise exception 'apps.infra_profile is written by the platform only' using errcode = '42501';
    end if;
    if tg_op = 'UPDATE' and new.infra_profile is distinct from old.infra_profile then
      raise exception 'apps.infra_profile is written by the platform only' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists guard_app_infra_profile on amux.apps;
create trigger guard_app_infra_profile
  before insert or update of infra_profile on amux.apps
  for each row execute function amux.guard_app_infra_profile();

-- ── Lifecycle snapshot: remember the account the deployment is in ─────────

create or replace function amux.snapshot_app_infra_profile() returns trigger
language plpgsql security definer set search_path = amux, pg_temp as $$
begin
  if not (coalesce(new.snapshot, '{}'::jsonb) ? 'infraProfile') then
    new.snapshot := coalesce(new.snapshot, '{}'::jsonb)
      || jsonb_build_object('infraProfile', (select a.infra_profile from amux.apps a where a.id = new.app_id));
  end if;
  return new;
end $$;

revoke all on function amux.snapshot_app_infra_profile() from public, anon, authenticated;

drop trigger if exists snapshot_app_infra_profile on amux.app_lifecycle_operations;
create trigger snapshot_app_infra_profile
  before insert on amux.app_lifecycle_operations
  for each row execute function amux.snapshot_app_infra_profile();
