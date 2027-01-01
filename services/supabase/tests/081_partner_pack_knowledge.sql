-- pgTAP tests for Partner Capability Packs Phase B2-a knowledge schema (#2940).
begin;
select plan(8);

-- 1. Table & RLS exist
select has_table(
  'amux',
  'team_applied_knowledge_seeds',
  'amux.team_applied_knowledge_seeds table exists'
);

select col_is_pk(
  'amux',
  'team_applied_knowledge_seeds',
  array['team_id', 'provider', 'seed_key'],
  'team_applied_knowledge_seeds PK is (team_id, provider, seed_key)'
);

-- 2. knowledge_mounts / knowledge_seeds array check constraints on partner_capability_packs
insert into amux.partner_capability_packs (provider, slug, display_name)
values ('betly', 'betly-kb-test', 'Betly KB Test');

select throws_ok(
  $$update amux.partner_capability_packs
       set knowledge_mounts = '{}'::jsonb
     where provider = 'betly' and slug = 'betly-kb-test'$$,
  '23514',
  null,
  'knowledge_mounts check constraint rejects non-array jsonb'
);

select throws_ok(
  $$update amux.partner_capability_packs
       set knowledge_seeds = '"bad"'::jsonb
     where provider = 'betly' and slug = 'betly-kb-test'$$,
  '23514',
  null,
  'knowledge_seeds check constraint rejects non-array jsonb'
);

-- 3. Insert valid seed ack row for a test org/team
insert into public.orgs (id, name)
values ('29400000-0000-4000-8000-000000000001', 'KB Test Org');

insert into amux.teams (id, oid, name, slug)
values ('29400000-0000-4000-8000-000000000002', '29400000-0000-4000-8000-000000000001', 'KB Team', 'kb-test-team-2940');

insert into amux.team_applied_knowledge_seeds (team_id, provider, pack_slug, seed_key, content_hash)
values (
  '29400000-0000-4000-8000-000000000002',
  'betly',
  'betly-core',
  'climbing-gym-sop',
  repeat('a', 64)
);

select is(
  (select count(*)::int from amux.team_applied_knowledge_seeds where team_id = '29400000-0000-4000-8000-000000000002'),
  1,
  'inserts valid team_applied_knowledge_seeds row'
);

-- 4. Duplicate (team_id, provider, seed_key) violates PK
select throws_ok(
  $$insert into amux.team_applied_knowledge_seeds (team_id, provider, pack_slug, seed_key, content_hash)
    values ('29400000-0000-4000-8000-000000000002', 'betly', 'betly-core', 'climbing-gym-sop', repeat('b', 64))$$,
  '23505',
  null,
  'duplicate (team_id, provider, seed_key) is rejected by PK'
);

-- 5. Invalid content_hash rejected
select throws_ok(
  $$insert into amux.team_applied_knowledge_seeds (team_id, provider, pack_slug, seed_key, content_hash)
    values ('29400000-0000-4000-8000-000000000002', 'betly', 'betly-core', 'other-seed', 'not-a-sha256')$$,
  '23514',
  null,
  'invalid content_hash rejected by check constraint'
);

-- 6. Unknown partner provider rejected by FK
select throws_ok(
  $$insert into amux.team_applied_knowledge_seeds (team_id, provider, pack_slug, seed_key, content_hash)
    values ('29400000-0000-4000-8000-000000000002', 'unknown-partner', 'pack', 'seed-1', repeat('c', 64))$$,
  '23503',
  null,
  'unknown partner provider rejected by FK'
);

select * from finish();
rollback;
