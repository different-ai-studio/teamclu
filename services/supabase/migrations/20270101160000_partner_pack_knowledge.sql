-- Partner Capability Packs Phase B2-a (#2940):
-- Track one-time partner knowledge seed initialization per team and enforce
-- jsonb array shape on partner_capability_packs.knowledge_mounts / knowledge_seeds.
--
-- Design: docs/specs/2027-01-01-partner-capability-packs-design.md (§4.7)
-- Idempotent migration safe for fresh bootstrap and live environments.

do $$
begin
  if not exists (
    select 1
      from pg_constraint
     where conname = 'partner_capability_packs_knowledge_mounts_is_array'
       and conrelid = 'amux.partner_capability_packs'::regclass
  ) then
    alter table amux.partner_capability_packs
      add constraint partner_capability_packs_knowledge_mounts_is_array
      check (jsonb_typeof(knowledge_mounts) = 'array');
  end if;

  if not exists (
    select 1
      from pg_constraint
     where conname = 'partner_capability_packs_knowledge_seeds_is_array'
       and conrelid = 'amux.partner_capability_packs'::regclass
  ) then
    alter table amux.partner_capability_packs
      add constraint partner_capability_packs_knowledge_seeds_is_array
      check (jsonb_typeof(knowledge_seeds) = 'array');
  end if;
end $$;

create table if not exists amux.team_applied_knowledge_seeds (
  team_id      uuid not null references amux.teams(id) on delete cascade,
  provider     text not null references amux.partners(provider) on delete cascade,
  pack_slug    text not null check (pack_slug ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  seed_key     text not null check (seed_key ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  content_hash text not null check (content_hash ~ '^[a-f0-9]{64}$'),
  applied_at   timestamptz not null default now(),
  primary key (team_id, provider, seed_key)
);

create index if not exists idx_team_applied_knowledge_seeds_team
  on amux.team_applied_knowledge_seeds(team_id);

alter table amux.team_applied_knowledge_seeds enable row level security;

drop policy if exists team_applied_knowledge_seeds_select_member
  on amux.team_applied_knowledge_seeds;
create policy team_applied_knowledge_seeds_select_member
  on amux.team_applied_knowledge_seeds
  for select
  using (amux.is_team_member(team_id));

drop policy if exists team_applied_knowledge_seeds_insert_member
  on amux.team_applied_knowledge_seeds;
create policy team_applied_knowledge_seeds_insert_member
  on amux.team_applied_knowledge_seeds
  for insert
  with check (amux.is_team_member(team_id));

grant select, insert on amux.team_applied_knowledge_seeds to authenticated;
grant all on amux.team_applied_knowledge_seeds to service_role;
