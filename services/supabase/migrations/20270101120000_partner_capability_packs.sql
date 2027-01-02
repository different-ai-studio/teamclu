-- Partner Capability Packs protocol (Phase A1-a, #2911).
-- Design: docs/specs/2027-01-01-partner-capability-packs-design.md
--
-- Introduces a generic, partner-scoped capability pack catalog:
--   1. amux.partners: registered SaaS partners + allowed npm scopes; replaces
--      the hardcoded provider CHECK on amux.sso_org_bindings with an FK.
--   2. amux.marketplace_skills: visibility ('public' | 'partner') and
--      partner_provider so partner skills never appear in the public catalog.
--   3. amux.partner_capability_packs + skills + connectors + revisions:
--      partner-managed packs projected server-side onto every team of orgs
--      bound to that partner via amux.sso_org_bindings.
--   4. amux.consume_handoff_flow: atomically consumes a handoff flow, wipes
--      payload->'connectorBootstrap' in the database, and returns the original
--      payload once to the caller.
--
-- Everything in partner_* and amux.partners stays service_role only.
-- Idempotent: self-host apply-migrations may re-run safely.

-- ---------------------------------------------------------------------------
-- 1. amux.partners — registered partners & npm package allowlist
-- ---------------------------------------------------------------------------
create table if not exists amux.partners (
  provider text primary key,
  display_name text not null,
  status text not null default 'active',
  allowed_npm_scopes text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint partners_provider_format
    check (provider ~ '^[a-z0-9][a-z0-9-]{1,31}$'),
  constraint partners_display_name_len
    check (char_length(display_name) between 1 and 80),
  constraint partners_status_valid
    check (status in ('active', 'disabled'))
);

drop trigger if exists partners_bump_updated_at on amux.partners;
create trigger partners_bump_updated_at
  before update on amux.partners
  for each row execute function amux.bump_updated_at();

insert into amux.partners (provider, display_name, status, allowed_npm_scopes)
values
  ('wecom',    '企业微信', 'active', '{}'),
  ('dingtalk', '钉钉',     'active', '{}'),
  ('feishu',   '飞书',     'active', '{}'),
  ('betly',    'Betly',    'active', array['@betly/cli'])
on conflict (provider) do nothing;

-- Replace the hardcoded provider CHECK on amux.sso_org_bindings with an FK
-- referencing amux.partners(provider) so new partners are data, not DDL.
alter table amux.sso_org_bindings
  drop constraint if exists sso_org_bindings_provider_check;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'sso_org_bindings_provider_fkey'
  ) then
    alter table amux.sso_org_bindings
      add constraint sso_org_bindings_provider_fkey
      foreign key (provider) references amux.partners(provider);
  end if;
end $$;

alter table amux.partners enable row level security;
revoke all on table amux.partners from public, anon, authenticated;
grant select, insert, update, delete on table amux.partners to service_role;

-- ---------------------------------------------------------------------------
-- 2. amux.marketplace_skills — visibility isolation for partner skills
-- ---------------------------------------------------------------------------
alter table amux.marketplace_skills
  add column if not exists visibility text not null default 'public',
  add column if not exists partner_provider text references amux.partners(provider);

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'marketplace_skills_visibility_valid'
  ) then
    alter table amux.marketplace_skills
      add constraint marketplace_skills_visibility_valid
      check (visibility in ('public', 'partner'));
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'marketplace_skills_visibility_partner_consistent'
  ) then
    alter table amux.marketplace_skills
      add constraint marketplace_skills_visibility_partner_consistent
      check (
        (visibility = 'public' and partner_provider is null)
        or (visibility = 'partner' and partner_provider is not null)
      );
  end if;
end $$;

create index if not exists idx_marketplace_skills_partner_provider
  on amux.marketplace_skills (partner_provider, slug)
  where visibility = 'partner';

-- Tighten authenticated SELECT policies so partner-scoped skills never leak
-- through the public marketplace catalog. Partner skills are projected by FC
-- over service_role only for teams whose org is bound to that partner.
drop policy if exists marketplace_skills_select_published on amux.marketplace_skills;
create policy marketplace_skills_select_published on amux.marketplace_skills
  for select to authenticated
  using (status = 'published' and visibility = 'public');

drop policy if exists marketplace_skill_versions_select_published on amux.marketplace_skill_versions;
create policy marketplace_skill_versions_select_published on amux.marketplace_skill_versions
  for select to authenticated
  using (
    published_at is not null
    and exists (
      select 1 from amux.marketplace_skills s
      where s.id = skill_id
        and s.status = 'published'
        and s.visibility = 'public'
    )
  );

-- ---------------------------------------------------------------------------
-- 3. amux.partner_capability_packs & children
-- ---------------------------------------------------------------------------
create table if not exists amux.partner_capability_packs (
  id uuid primary key default gen_random_uuid(),
  provider text not null references amux.partners(provider),
  slug text not null,
  display_name text not null,
  summary text not null default '',
  install_policy text not null default 'org_required',
  auto_enable boolean not null default true,
  revision integer not null default 1,
  -- Phase B reserved: read-only knowledge mounts & one-time SOP seed templates.
  knowledge_mounts jsonb not null default '[]'::jsonb,
  knowledge_seeds jsonb not null default '[]'::jsonb,
  published_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint partner_capability_packs_slug_format
    check (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  constraint partner_capability_packs_display_name_len
    check (char_length(display_name) between 1 and 80),
  constraint partner_capability_packs_summary_len
    check (char_length(summary) <= 400),
  constraint partner_capability_packs_install_policy_valid
    check (install_policy in ('opt_in', 'org_required')),
  constraint partner_capability_packs_revision_positive
    check (revision >= 1),
  constraint partner_capability_packs_knowledge_arrays
    check (
      jsonb_typeof(knowledge_mounts) = 'array'
      and jsonb_typeof(knowledge_seeds) = 'array'
    )
);

create unique index if not exists uniq_partner_capability_packs_provider_slug
  on amux.partner_capability_packs (provider, slug);

create index if not exists idx_partner_capability_packs_provider_enabled
  on amux.partner_capability_packs (provider)
  where auto_enable = true;

drop trigger if exists partner_capability_packs_bump_updated_at on amux.partner_capability_packs;
create trigger partner_capability_packs_bump_updated_at
  before update on amux.partner_capability_packs
  for each row execute function amux.bump_updated_at();

create table if not exists amux.partner_capability_pack_skills (
  pack_id uuid not null references amux.partner_capability_packs(id) on delete cascade,
  skill_slug text not null,
  pinned_version integer,
  primary key (pack_id, skill_slug),
  constraint partner_capability_pack_skills_slug_safe
    check (
      char_length(skill_slug) between 1 and 64
      and skill_slug !~ '[/\\]'
    ),
  constraint partner_capability_pack_skills_pinned_positive
    check (pinned_version is null or pinned_version >= 1)
);

create table if not exists amux.partner_capability_pack_connectors (
  id uuid primary key default gen_random_uuid(),
  pack_id uuid not null references amux.partner_capability_packs(id) on delete cascade,
  connector_key text not null,
  npm_package text not null,
  locked_version text not null,
  min_version text not null,
  detect_bin text not null,
  detect_args jsonb not null default '["--version"]'::jsonb,
  login_check_args jsonb not null default '[]'::jsonb,
  login_args jsonb not null default '[]'::jsonb,
  bootstrap_login_args jsonb not null default '[]'::jsonb,
  runtime_env jsonb not null default '{}'::jsonb,
  login_mode text not null default 'browser',
  source text not null default 'npm',
  registry_url text,
  constraint partner_pack_connectors_key_format
    check (connector_key ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  constraint partner_pack_connectors_npm_package
    check (npm_package ~ '^(@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$'),
  constraint partner_pack_connectors_locked_version
    check (locked_version ~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$'),
  constraint partner_pack_connectors_min_version
    check (min_version ~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$'),
  constraint partner_pack_connectors_detect_bin
    check (detect_bin ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  constraint partner_pack_connectors_args_types
    check (
      jsonb_typeof(detect_args) = 'array'
      and jsonb_typeof(login_check_args) = 'array'
      and jsonb_typeof(login_args) = 'array'
      and jsonb_typeof(bootstrap_login_args) = 'array'
      and jsonb_typeof(runtime_env) = 'object'
    ),
  constraint partner_pack_connectors_login_mode_valid
    check (login_mode in ('none', 'qrcode', 'browser', 'device_code', 'token')),
  constraint partner_pack_connectors_source_valid
    check (source = 'npm'),
  constraint partner_pack_connectors_registry_valid
    check (
      registry_url is null
      or registry_url in (
        'https://registry.npmjs.org',
        'https://registry.npmmirror.com'
      )
    )
);

create unique index if not exists uniq_partner_pack_connectors_key
  on amux.partner_capability_pack_connectors (pack_id, connector_key);

create table if not exists amux.partner_capability_pack_revisions (
  pack_id uuid not null references amux.partner_capability_packs(id) on delete cascade,
  revision integer not null,
  snapshot jsonb not null,
  changelog text not null default '',
  published_at timestamptz not null default now(),
  primary key (pack_id, revision),
  constraint partner_pack_revisions_positive check (revision >= 1),
  constraint partner_pack_revisions_snapshot_object check (jsonb_typeof(snapshot) = 'object')
);

alter table amux.partner_capability_packs enable row level security;
alter table amux.partner_capability_pack_skills enable row level security;
alter table amux.partner_capability_pack_connectors enable row level security;
alter table amux.partner_capability_pack_revisions enable row level security;

revoke all on table amux.partner_capability_packs from public, anon, authenticated;
revoke all on table amux.partner_capability_pack_skills from public, anon, authenticated;
revoke all on table amux.partner_capability_pack_connectors from public, anon, authenticated;
revoke all on table amux.partner_capability_pack_revisions from public, anon, authenticated;

grant select, insert, update, delete on table amux.partner_capability_packs to service_role;
grant select, insert, update, delete on table amux.partner_capability_pack_skills to service_role;
grant select, insert, update, delete on table amux.partner_capability_pack_connectors to service_role;
grant select, insert, update, delete on table amux.partner_capability_pack_revisions to service_role;

-- ---------------------------------------------------------------------------
-- 4. amux.consume_handoff_flow — atomic consume + wipe connectorBootstrap
-- ---------------------------------------------------------------------------
-- Atomically marks an unconsumed, unexpired handoff flow as consumed AND strips
-- `connectorBootstrap` from `payload` in the same statement, returning the
-- original payload (including one-time opaque grants) to the caller once.
create or replace function amux.consume_handoff_flow(p_code_hash text)
returns table (
  state text,
  provider text,
  kind text,
  redirect text,
  code_challenge text,
  org_id uuid,
  requested_by uuid,
  user_id uuid,
  payload jsonb,
  expires_at timestamptz,
  consumed_at timestamptz,
  linked_at timestamptz
)
language sql
security definer
set search_path = pg_catalog, amux
as $$
  with target as (
    select f.state, f.payload
    from amux.sso_flows f
    where f.exchange_code_hash = p_code_hash
      and f.kind = 'handoff'
      and f.consumed_at is null
      and f.expires_at > now()
    for update
  ),
  updated as (
    update amux.sso_flows f
    set
      consumed_at = now(),
      payload = case
        when f.payload is null then null
        else f.payload - 'connectorBootstrap'
      end
    from target t
    where f.state = t.state
    returning
      f.state,
      f.provider,
      f.kind,
      f.redirect,
      f.code_challenge,
      f.org_id,
      f.requested_by,
      f.user_id,
      f.expires_at,
      f.consumed_at,
      f.linked_at
  )
  select
    u.state,
    u.provider,
    u.kind,
    u.redirect,
    u.code_challenge,
    u.org_id,
    u.requested_by,
    u.user_id,
    t.payload,
    u.expires_at,
    u.consumed_at,
    u.linked_at
  from updated u
  join target t on t.state = u.state;
$$;

revoke all on function amux.consume_handoff_flow(text) from public, anon, authenticated;
grant execute on function amux.consume_handoff_flow(text) to service_role;
