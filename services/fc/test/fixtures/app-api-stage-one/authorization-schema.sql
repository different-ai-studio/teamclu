-- Focused prerequisites for the actual P2 projection migration and lifecycle RPCs.
-- This is not a full platform migration-chain fixture.
create schema auth;
create table auth.users(id uuid primary key);
create function auth.uid() returns uuid language sql stable as $$
 select coalesce(nullif(current_setting('request.jwt.claim.sub',true),''),
 (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub'))::uuid;
$$;
create table public.orgs(id uuid primary key);
alter table amux.teams add column oid uuid references public.orgs;
create table amux.actors(id uuid primary key default gen_random_uuid(),team_id uuid references amux.teams,user_id uuid references auth.users,actor_type text);
create table amux.members(id uuid primary key references amux.actors on delete cascade,status text);
create table amux.agents(id uuid primary key references amux.actors on delete cascade,owner_member_id uuid references amux.members,status text);
create table amux.workspaces(id uuid primary key);
alter table amux.apps add column org_id uuid references public.orgs,
 add column created_by_actor_id uuid references amux.actors,add column workspace_id uuid references amux.workspaces,
 add column visibility text default 'personal',add column slug text,
 add column deploy_token text,add column deploy_started_at timestamptz,add column updated_at timestamptz default now(),
 add column fc_function_name text,add column auth_mode text,add column oauth_client_id text;
create table amux.app_cron_jobs(id uuid primary key default gen_random_uuid(),created_by_member_id uuid references amux.actors);
create table amux.app_env_vars(id uuid primary key default gen_random_uuid(),updated_by_member_id uuid references amux.actors);
create table amux.app_member_access(app_id uuid references amux.apps on delete cascade,member_id uuid references amux.actors on delete cascade,
 permission_level text,granted_by_member_id uuid references amux.actors,created_at timestamptz default now(),updated_at timestamptz default now(),primary key(app_id,member_id));
insert into auth.users values ('00000000-0000-4000-8000-000000000201'),('00000000-0000-4000-8000-000000000202'),('00000000-0000-4000-8000-000000000203'),('00000000-0000-4000-8000-000000000204');
insert into public.orgs select id from amux.teams;
update amux.teams set oid=id;
insert into amux.actors(id,team_id,user_id,actor_type) values
 ('00000000-0000-4000-8000-000000000401','00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000201','member'),
 ('00000000-0000-4000-8000-000000000402','00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000202','member'),
 ('00000000-0000-4000-8000-000000000403','00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000203','member'),
 ('00000000-0000-4000-8000-000000000404','00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000204','agent');
insert into amux.members select id,'active' from amux.actors where actor_type='member';
insert into amux.agents values('00000000-0000-4000-8000-000000000404','00000000-0000-4000-8000-000000000401','active');
update amux.apps set org_id=team_id,created_by_actor_id=case when team_id='00000000-0000-4000-8000-000000000001' then '00000000-0000-4000-8000-000000000401'::uuid else '00000000-0000-4000-8000-000000000403'::uuid end;
