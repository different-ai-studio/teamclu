-- Dynamic UI team declarative templates (#2815) and self-built app views (#2816).
-- Idempotent migration safe for both fresh bootstrap and live environments.

create table if not exists amux.ui_templates (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references amux.teams(id) on delete cascade,
  slug text not null check (slug ~ '^[a-z0-9][a-z0-9/_-]{0,95}$'),
  name text not null,
  description text not null default '',
  input_schema jsonb not null default '{}'::jsonb,
  spec_template jsonb not null,
  bound_skill_or_api text,
  version integer not null default 1 check (version >= 1),
  visibility text not null default 'team' check (visibility in ('team', 'org')),
  created_by_user_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (team_id, slug)
);

create index if not exists idx_ui_templates_team_id on amux.ui_templates(team_id);

alter table amux.ui_templates enable row level security;

drop policy if exists ui_templates_select_team_member on amux.ui_templates;
create policy ui_templates_select_team_member on amux.ui_templates
  for select
  using (amux.is_team_member(team_id));

drop policy if exists ui_templates_insert_team_member on amux.ui_templates;
create policy ui_templates_insert_team_member on amux.ui_templates
  for insert
  with check (amux.is_team_member(team_id));

drop policy if exists ui_templates_update_team_member on amux.ui_templates;
create policy ui_templates_update_team_member on amux.ui_templates
  for update
  using (amux.is_team_member(team_id))
  with check (amux.is_team_member(team_id));

drop policy if exists ui_templates_delete_team_member on amux.ui_templates;
create policy ui_templates_delete_team_member on amux.ui_templates
  for delete
  using (amux.is_team_member(team_id));

-- Self-built app declared views for zero-iframe AppEntryCard + side panel (#2816).
create table if not exists amux.app_views (
  id uuid primary key default gen_random_uuid(),
  app_id uuid not null references amux.apps(id) on delete cascade,
  view_id text not null check (view_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  title text not null,
  description text not null default '',
  path text not null check (path ~ '^/'),
  params_schema jsonb not null default '{}'::jsonb,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (app_id, view_id)
);

alter table amux.app_views
  add column if not exists enabled boolean not null default true;

create index if not exists idx_app_views_app_id on amux.app_views(app_id);

alter table amux.app_views enable row level security;

drop policy if exists app_views_select_authenticated on amux.app_views;
create policy app_views_select_authenticated on amux.app_views
  for select
  using (auth.uid() is not null);

grant select, insert, update, delete on amux.ui_templates to authenticated;
grant select, insert, update, delete on amux.app_views to authenticated;
