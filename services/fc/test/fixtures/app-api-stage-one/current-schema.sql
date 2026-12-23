-- Focused current-schema fixture, not the complete migration chain.
-- apps shape from baseline + current deployment/app_code migrations;
-- app_secrets PK/FK/RLS from 20260827000000_apps_self_serve_gitea.sql.
create role anon;
create role authenticated;
create role service_role bypassrls;
create schema amux;
grant usage on schema amux to anon, authenticated, service_role;
create table amux.teams(id uuid primary key);
create table amux.apps(
 id uuid primary key default gen_random_uuid(), team_id uuid not null references amux.teams,
 app_code text not null unique, fc_status text, fc_endpoint text, deployed_revision text, git_commit_sha text
);
create table amux.app_secrets(
 app_id uuid not null references amux.apps(id) on delete cascade,
 kind text not null, ciphertext text not null,
 created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
 primary key(app_id,kind)
);
alter table amux.app_secrets enable row level security;
grant all on amux.app_secrets to service_role;
insert into amux.teams values ('00000000-0000-4000-8000-000000000001'),('00000000-0000-4000-8000-000000000002');
insert into amux.apps(id,team_id,app_code,fc_status,fc_endpoint,deployed_revision) values
 ('00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000001','a-0123456789ab','live','https://fixture.invalid','deploy-1'),
 ('00000000-0000-4000-8000-000000000012','00000000-0000-4000-8000-000000000001','a-0123456789ac','live','https://fixture.invalid','deploy-1'),
 ('00000000-0000-4000-8000-000000000021','00000000-0000-4000-8000-000000000002','a-0123456789ad','live','https://fixture.invalid','deploy-1');

-- Current 20261127200000 P3 trigger, included to exercise resolved BEFORE values.
create function amux.trg_apps_deployed_revision() returns trigger language plpgsql set search_path to '' as $$
begin
 if new.git_commit_sha is distinct from old.git_commit_sha and new.deployed_revision is not distinct from old.deployed_revision then new.deployed_revision:=new.git_commit_sha; end if;
 return new;
end $$;
create trigger apps_deployed_revision before update of git_commit_sha on amux.apps for each row execute function amux.trg_apps_deployed_revision();
