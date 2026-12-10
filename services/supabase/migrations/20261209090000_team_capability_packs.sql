-- 团队能力包（#2262 第一期）。
--
-- 一个能力包是团队目录里的一份清单：引用本团队 skill 注册表里已经发布的
-- skill（slug + 版本），外加若干 CLI 连接器声明（npm 包、锁定版本、检测命令、
-- 最低版本、登录检查和登录命令）。它不上传 skill 包体，也不代管 CLI 凭证。
--
-- 和 team_mcp 一样，目录不等于在成员机器上生效。owner/admin 写入目录；成员
-- 只能给自己记一条安装。真正把 CLI 装进 ~/.amuxd/cache/tools 并放上 agent PATH
-- 的是本机 amuxd，不走这张表。
--
-- 第一期不做：远程 MCP 连接器、客户端 OAuth、默认开启/强制下发、替团队共享
-- agent 安装、第三方上传、公共市场。
--
-- Idempotent：self-host 的 apply-migrations 会重复执行。

-- ---------------------------------------------------------------------------
-- 1. team_capability_packs
-- ---------------------------------------------------------------------------
create table if not exists amux.team_capability_packs (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references amux.teams(id) on delete cascade,
  slug text not null,
  display_name text not null,
  summary text not null default '',
  created_by uuid references amux.actors(id) on delete set null,
  updated_by uuid references amux.actors(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint team_capability_packs_slug_format
    check (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  constraint team_capability_packs_display_name_len
    check (char_length(display_name) between 1 and 80),
  constraint team_capability_packs_summary_len
    check (char_length(summary) <= 400)
);

create unique index if not exists uniq_team_capability_packs_team_slug
  on amux.team_capability_packs (team_id, slug);

create index if not exists idx_team_capability_packs_team
  on amux.team_capability_packs (team_id);

-- ---------------------------------------------------------------------------
-- 2. team_capability_pack_skills
-- ---------------------------------------------------------------------------
-- 引用注册表，不复制包体。version 是安装时应装的那一版，不是“永远跟随最新”。
create table if not exists amux.team_capability_pack_skills (
  pack_id uuid not null references amux.team_capability_packs(id) on delete cascade,
  skill_slug text not null,
  skill_version integer not null,
  primary key (pack_id, skill_slug),
  constraint team_capability_pack_skills_slug_safe
    check (
      char_length(skill_slug) between 1 and 64
      and skill_slug !~ '[/\\]'
      and skill_version >= 1
    )
);

-- ---------------------------------------------------------------------------
-- 3. team_capability_pack_connectors
-- ---------------------------------------------------------------------------
-- CLI 连接器声明。版本必须是精确 semver，不能是 range 或 latest：装上去之后
-- 不自动升级，目录改了锁定版本只是让客户端提示。
create table if not exists amux.team_capability_pack_connectors (
  id uuid primary key default gen_random_uuid(),
  pack_id uuid not null references amux.team_capability_packs(id) on delete cascade,
  connector_key text not null,
  npm_package text not null,
  locked_version text not null,
  detect_bin text not null,
  detect_args jsonb not null default '["--version"]'::jsonb,
  min_version text not null,
  login_check_args jsonb not null,
  login_args jsonb not null,
  source text not null default 'npm',
  registry_url text,
  constraint team_capability_pack_connectors_key_format
    check (connector_key ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  constraint team_capability_pack_connectors_npm_package
    check (npm_package ~ '^(@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$'),
  constraint team_capability_pack_connectors_locked_version
    check (locked_version ~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$'),
  constraint team_capability_pack_connectors_min_version
    check (min_version ~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$'),
  constraint team_capability_pack_connectors_detect_bin
    check (detect_bin ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  constraint team_capability_pack_connectors_args_arrays
    check (
      jsonb_typeof(detect_args) = 'array'
      and jsonb_typeof(login_check_args) = 'array'
      and jsonb_typeof(login_args) = 'array'
    ),
  constraint team_capability_pack_connectors_source
    check (source = 'npm'),
  constraint team_capability_pack_connectors_registry
    check (
      registry_url is null
      or registry_url in (
        'https://registry.npmjs.org',
        'https://registry.npmmirror.com'
      )
    )
);

create unique index if not exists uniq_team_capability_pack_connectors_key
  on amux.team_capability_pack_connectors (pack_id, connector_key);

-- ---------------------------------------------------------------------------
-- 4. team_capability_pack_installs
-- ---------------------------------------------------------------------------
-- 成员自己的安装意图。CLI 文件在本机；这行只回答“我要这个包”。
create table if not exists amux.team_capability_pack_installs (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references amux.teams(id) on delete cascade,
  pack_id uuid not null references amux.team_capability_packs(id) on delete cascade,
  actor_id uuid not null references amux.actors(id) on delete cascade,
  installed_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists uniq_team_capability_pack_install
  on amux.team_capability_pack_installs (actor_id, pack_id);

create index if not exists idx_team_capability_pack_installs_team
  on amux.team_capability_pack_installs (team_id);

-- ---------------------------------------------------------------------------
-- 5. updated_at
-- ---------------------------------------------------------------------------
drop trigger if exists team_capability_packs_bump_updated_at on amux.team_capability_packs;
create trigger team_capability_packs_bump_updated_at
  before update on amux.team_capability_packs
  for each row execute function amux.bump_updated_at();

drop trigger if exists team_capability_pack_installs_bump_updated_at
  on amux.team_capability_pack_installs;
create trigger team_capability_pack_installs_bump_updated_at
  before update on amux.team_capability_pack_installs
  for each row execute function amux.bump_updated_at();

-- ---------------------------------------------------------------------------
-- 6. RLS
-- ---------------------------------------------------------------------------
alter table amux.team_capability_packs enable row level security;
alter table amux.team_capability_pack_skills enable row level security;
alter table amux.team_capability_pack_connectors enable row level security;
alter table amux.team_capability_pack_installs enable row level security;

drop policy if exists team_capability_packs_select_if_member on amux.team_capability_packs;
create policy team_capability_packs_select_if_member on amux.team_capability_packs
  for select using (amux.is_team_member(team_id));

drop policy if exists team_capability_packs_insert_if_admin on amux.team_capability_packs;
create policy team_capability_packs_insert_if_admin on amux.team_capability_packs
  for insert with check (amux.is_team_admin_or_owner(team_id));

drop policy if exists team_capability_packs_update_if_admin on amux.team_capability_packs;
create policy team_capability_packs_update_if_admin on amux.team_capability_packs
  for update using (amux.is_team_admin_or_owner(team_id));

drop policy if exists team_capability_packs_delete_if_admin on amux.team_capability_packs;
create policy team_capability_packs_delete_if_admin on amux.team_capability_packs
  for delete using (amux.is_team_admin_or_owner(team_id));

-- 子表没有 team_id，跟着包的成员身份走。
drop policy if exists team_capability_pack_skills_select_if_member
  on amux.team_capability_pack_skills;
create policy team_capability_pack_skills_select_if_member
  on amux.team_capability_pack_skills
  for select using (
    exists (
      select 1 from amux.team_capability_packs p
      where p.id = pack_id and amux.is_team_member(p.team_id)
    )
  );

drop policy if exists team_capability_pack_skills_write_if_admin
  on amux.team_capability_pack_skills;
create policy team_capability_pack_skills_write_if_admin
  on amux.team_capability_pack_skills
  for all using (
    exists (
      select 1 from amux.team_capability_packs p
      where p.id = pack_id and amux.is_team_admin_or_owner(p.team_id)
    )
  ) with check (
    exists (
      select 1 from amux.team_capability_packs p
      where p.id = pack_id and amux.is_team_admin_or_owner(p.team_id)
    )
  );

drop policy if exists team_capability_pack_connectors_select_if_member
  on amux.team_capability_pack_connectors;
create policy team_capability_pack_connectors_select_if_member
  on amux.team_capability_pack_connectors
  for select using (
    exists (
      select 1 from amux.team_capability_packs p
      where p.id = pack_id and amux.is_team_member(p.team_id)
    )
  );

drop policy if exists team_capability_pack_connectors_write_if_admin
  on amux.team_capability_pack_connectors;
create policy team_capability_pack_connectors_write_if_admin
  on amux.team_capability_pack_connectors
  for all using (
    exists (
      select 1 from amux.team_capability_packs p
      where p.id = pack_id and amux.is_team_admin_or_owner(p.team_id)
    )
  ) with check (
    exists (
      select 1 from amux.team_capability_packs p
      where p.id = pack_id and amux.is_team_admin_or_owner(p.team_id)
    )
  );

drop policy if exists team_capability_pack_installs_select_if_member
  on amux.team_capability_pack_installs;
create policy team_capability_pack_installs_select_if_member
  on amux.team_capability_pack_installs
  for select using (amux.is_team_member(team_id));

-- 只能装给自己。第一期不给团队共享 agent 开这道口。
drop policy if exists team_capability_pack_installs_write_self_only
  on amux.team_capability_pack_installs;
create policy team_capability_pack_installs_write_self_only
  on amux.team_capability_pack_installs
  for all using (
    amux.is_team_member(team_id)
    and actor_id = amux.current_actor_id_for_team(team_id)
  ) with check (
    amux.is_team_member(team_id)
    and actor_id = amux.current_actor_id_for_team(team_id)
  );

-- ---------------------------------------------------------------------------
-- 7. 授权
-- ---------------------------------------------------------------------------
grant select, insert, update, delete on amux.team_capability_packs to authenticated;
grant select, insert, update, delete on amux.team_capability_pack_skills to authenticated;
grant select, insert, update, delete on amux.team_capability_pack_connectors to authenticated;
grant select, insert, update, delete on amux.team_capability_pack_installs to authenticated;
