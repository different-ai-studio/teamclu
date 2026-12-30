-- 团队记忆（Team Memory）数据表与 RLS（#2801 / #2830 Slice 1）。
--
-- 设计文档：docs/specs/2026-12-30-team-memory-design.md
--
-- 两张表：
--   1. amux.team_memories           — 正式记忆主表（team / personal，预留 role）
--   2. amux.team_memory_candidates  — 待确认候选表（Agent 只起草，真人确认才写入主表）
--
-- Idempotent：self-host 的 apply-migrations 会重复执行。

-- ---------------------------------------------------------------------------
-- 1. amux.team_memories
-- ---------------------------------------------------------------------------
create table if not exists amux.team_memories (
  id                     uuid primary key default gen_random_uuid(),
  team_id                uuid not null references amux.teams(id) on delete cascade,
  scope                  text not null,
  scope_target_id        uuid null,
  category               text not null,
  content                text not null,
  status                 text not null default 'active',
  pinned                 boolean not null default false,

  valid_from             timestamptz not null default now(),
  valid_until            timestamptz null,
  superseded_by_id       uuid null references amux.team_memories(id) on delete set null,

  source_session_id      uuid null references amux.sessions(id) on delete set null,
  source_message_id      uuid null,
  evidence_quote         text null,
  proposed_by_actor_id   uuid not null references amux.actors(id) on delete restrict,
  confirmed_by_actor_id  uuid null references amux.actors(id) on delete set null,

  hit_count              integer not null default 0,
  last_used_at           timestamptz null,

  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),

  constraint team_memories_scope_check
    check (scope in ('team', 'personal', 'role')),
  constraint team_memories_scope_target_check
    check (
      (scope = 'team' and scope_target_id is null)
      or (scope in ('personal', 'role') and scope_target_id is not null)
    ),
  constraint team_memories_category_check
    check (category in ('rule', 'glossary', 'context', 'pitfall', 'preference')),
  constraint team_memories_status_check
    check (status in ('active', 'superseded', 'archived')),
  constraint team_memories_content_len_check
    check (char_length(trim(content)) between 6 and 500),
  constraint team_memories_hit_count_check
    check (hit_count >= 0)
);

-- 预留语义检索列（仅在实例已安装 pgvector 时挂载，避免无扩展环境迁移失败）
do $$
begin
  if exists (select 1 from pg_type where typname = 'vector') then
    alter table amux.team_memories
      add column if not exists embedding vector(1536) null;
  end if;
exception
  when others then
    null;
end
$$;

create index if not exists idx_team_memories_active_scope
  on amux.team_memories (team_id, scope, scope_target_id, pinned desc, hit_count desc, updated_at desc)
  where status = 'active';

create index if not exists idx_team_memories_team_status
  on amux.team_memories (team_id, status, updated_at desc);

create index if not exists idx_team_memories_source_session
  on amux.team_memories (source_session_id)
  where source_session_id is not null;

-- pg_trgm 中文关键词与查重索引（兼容 public / extensions schema）
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_trgm') then
    begin
      create extension if not exists pg_trgm;
    exception
      when insufficient_privilege then
        null;
    end;
  end if;

  if exists (select 1 from pg_opclass where opcname = 'gin_trgm_ops') then
    execute 'create index if not exists idx_team_memories_content_trgm on amux.team_memories using gin (content gin_trgm_ops) where status = ''active''';
  end if;
exception
  when others then
    null;
end
$$;

-- ---------------------------------------------------------------------------
-- 2. amux.team_memory_candidates
-- ---------------------------------------------------------------------------
create table if not exists amux.team_memory_candidates (
  id                      uuid primary key default gen_random_uuid(),
  team_id                 uuid not null references amux.teams(id) on delete cascade,
  session_id              uuid null references amux.sessions(id) on delete set null,
  message_id              uuid null,
  trigger_source          text not null default 'explicit',
  scope                   text not null default 'team',
  scope_target_id         uuid null,
  category                text not null default 'context',
  content                 text not null,
  evidence_quote          text null,
  confidence              real null,
  suggested_supersede_id  uuid null references amux.team_memories(id) on delete set null,
  redaction_warnings      jsonb not null default '[]'::jsonb,
  status                  text not null default 'pending',
  proposed_by_actor_id    uuid not null references amux.actors(id) on delete restrict,
  reviewed_by_actor_id    uuid null references amux.actors(id) on delete set null,
  committed_memory_id     uuid null references amux.team_memories(id) on delete set null,
  expires_at              timestamptz not null default (now() + interval '14 days'),
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),

  constraint team_memory_candidates_trigger_check
    check (trigger_source in ('explicit', 'correction_agent', 'correction_feedback', 'manual_message', 'dreaming')),
  constraint team_memory_candidates_scope_check
    check (scope in ('team', 'personal', 'role')),
  constraint team_memory_candidates_category_check
    check (category in ('rule', 'glossary', 'context', 'pitfall', 'preference')),
  constraint team_memory_candidates_status_check
    check (status in ('pending', 'approved', 'rejected', 'expired')),
  constraint team_memory_candidates_content_len_check
    check (char_length(trim(content)) between 6 and 500),
  constraint team_memory_candidates_redaction_warnings_array
    check (jsonb_typeof(redaction_warnings) = 'array')
);

create index if not exists idx_team_memory_candidates_pending
  on amux.team_memory_candidates (team_id, status, created_at desc)
  where status = 'pending';

create index if not exists idx_team_memory_candidates_session
  on amux.team_memory_candidates (session_id, status, created_at desc)
  where session_id is not null;

-- ---------------------------------------------------------------------------
-- 3. updated_at triggers (own trigger function for split-owner Dev/Prod RDS)
-- ---------------------------------------------------------------------------
create or replace function amux.team_memories_bump_updated_at()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

revoke all on function amux.team_memories_bump_updated_at()
  from public, anon, authenticated, service_role;

drop trigger if exists team_memories_bump_updated_at on amux.team_memories;
create trigger team_memories_bump_updated_at
  before update on amux.team_memories
  for each row execute function amux.team_memories_bump_updated_at();

drop trigger if exists team_memory_candidates_bump_updated_at on amux.team_memory_candidates;
create trigger team_memory_candidates_bump_updated_at
  before update on amux.team_memory_candidates
  for each row execute function amux.team_memories_bump_updated_at();

-- ---------------------------------------------------------------------------
-- 4. Helpers for RLS
-- ---------------------------------------------------------------------------
create or replace function amux.is_human_team_member(p_team_id uuid)
returns boolean
language sql
stable
security definer
set search_path = amux, public, auth
as $$
  select exists (
    select 1
      from amux.actors a
     where a.team_id = p_team_id
       and a.user_id = auth.uid()
       and a.actor_type = 'member'
  );
$$;

create or replace function amux.is_caller_actor(p_team_id uuid, p_actor_id uuid)
returns boolean
language sql
stable
security definer
set search_path = amux, public, auth
as $$
  select exists (
    select 1
      from amux.actors a
     where a.id = p_actor_id
       and a.team_id = p_team_id
       and a.user_id = auth.uid()
  );
$$;

revoke all on function amux.is_human_team_member(uuid)
  from public, anon, authenticated, service_role;
revoke all on function amux.is_caller_actor(uuid, uuid)
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 5. RLS
-- ---------------------------------------------------------------------------
alter table amux.team_memories enable row level security;
alter table amux.team_memory_candidates enable row level security;

-- team_memories: SELECT
drop policy if exists team_memories_select on amux.team_memories;
create policy team_memories_select on amux.team_memories
  for select using (
    (scope = 'team' and amux.is_team_member(team_id))
    or (scope = 'personal' and amux.is_caller_actor(team_id, scope_target_id))
  );

-- team_memories: INSERT (team 记忆仅真人成员可写入；personal 仅本人可写)
drop policy if exists team_memories_insert on amux.team_memories;
create policy team_memories_insert on amux.team_memories
  for insert with check (
    (scope = 'team' and amux.is_human_team_member(team_id))
    or (scope = 'personal' and amux.is_caller_actor(team_id, scope_target_id))
  );

-- team_memories: UPDATE
drop policy if exists team_memories_update on amux.team_memories;
create policy team_memories_update on amux.team_memories
  for update using (
    (scope = 'team' and amux.is_human_team_member(team_id))
    or (scope = 'personal' and amux.is_caller_actor(team_id, scope_target_id))
  );

-- team_memories: DELETE (soft archive preferred; restrict hard delete to human member / owner)
drop policy if exists team_memories_delete on amux.team_memories;
create policy team_memories_delete on amux.team_memories
  for delete using (
    (scope = 'team' and amux.is_human_team_member(team_id))
    or (scope = 'personal' and amux.is_caller_actor(team_id, scope_target_id))
  );

-- team_memory_candidates: SELECT
drop policy if exists team_memory_candidates_select on amux.team_memory_candidates;
create policy team_memory_candidates_select on amux.team_memory_candidates
  for select using (
    (scope = 'team' and amux.is_team_member(team_id))
    or (scope = 'personal' and amux.is_caller_actor(team_id, scope_target_id))
  );

-- team_memory_candidates: INSERT (任何团队成员含 Agent 均可提议候选)
drop policy if exists team_memory_candidates_insert on amux.team_memory_candidates;
create policy team_memory_candidates_insert on amux.team_memory_candidates
  for insert with check (
    amux.is_team_member(team_id)
  );

-- team_memory_candidates: UPDATE (审稿确认/拒绝仅真人成员或 personal 本人)
drop policy if exists team_memory_candidates_update on amux.team_memory_candidates;
create policy team_memory_candidates_update on amux.team_memory_candidates
  for update using (
    (scope = 'team' and amux.is_human_team_member(team_id))
    or (scope = 'personal' and amux.is_caller_actor(team_id, scope_target_id))
  );

comment on table amux.team_memories is 'ops-mcp-reader: business';
comment on table amux.team_memory_candidates is 'ops-mcp-reader: business';

revoke all on amux.team_memories from public, anon;
revoke all on amux.team_memory_candidates from public, anon;
grant select, insert, update, delete on amux.team_memories to authenticated, service_role;
grant select, insert, update, delete on amux.team_memory_candidates to authenticated, service_role;
grant execute on function amux.is_human_team_member(uuid) to authenticated, service_role;
grant execute on function amux.is_caller_actor(uuid, uuid) to authenticated, service_role;
