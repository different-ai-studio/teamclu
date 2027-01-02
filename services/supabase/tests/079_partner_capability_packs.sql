-- 20270101120000_partner_capability_packs.sql:
-- Partner registry, partner skill visibility isolation, partner capability
-- pack tables + RLS/privilege boundary, and atomic handoff bootstrap wipe.
begin;

select plan(17);

create or replace function pg_temp.raises_sqlstate(p_sql text, p_expected text)
returns boolean language plpgsql as $$
declare v_state text;
begin
  execute p_sql;
  return false;
exception when others then
  get stacked diagnostics v_state = returned_sqlstate;
  return v_state = p_expected;
end;
$$;

-- 1. Seeded partners exist including betly with @betly/cli scope allowlist.
select ok(
  exists (
    select 1 from amux.partners
    where provider = 'betly'
      and status = 'active'
      and '@betly/cli' = any(allowed_npm_scopes)
  ),
  'betly partner is seeded with @betly/cli allowed_npm_scopes');

-- 2. Adding a new partner dynamically allows sso_org_bindings to reference it.
insert into amux.partners (provider, display_name, allowed_npm_scopes)
values ('acme-erp', 'Acme ERP', array['@acme/cli']);

insert into public.orgs (id, name)
values ('00000000-0000-4000-8000-000000000791', 'Acme Test Org');

insert into amux.sso_org_bindings (provider, tenant_id, org_id, tenant_name)
values ('acme-erp', 'acme-tenant-1', '00000000-0000-4000-8000-000000000791', 'Acme Test Org');

select ok(
  exists (
    select 1 from amux.sso_org_bindings
    where provider = 'acme-erp' and tenant_id = 'acme-tenant-1'
  ),
  'sso_org_bindings accepts any partner registered in amux.partners');

-- 3. Unregistered partner in sso_org_bindings is rejected by FK (23503).
select ok(
  pg_temp.raises_sqlstate(
    $$insert into amux.sso_org_bindings (provider, tenant_id, org_id, tenant_name)
      values ('ghost-saas', 't-1', '00000000-0000-4000-8000-000000000791', 'Ghost')$$,
    '23503'),
  'sso_org_bindings rejects unregistered partner with FK violation');

-- 4. marketplace_skills visibility consistency check.
select ok(
  pg_temp.raises_sqlstate(
    $$insert into amux.marketplace_skills (slug, display_name, publisher, summary, category, visibility, partner_provider)
      values ('bad-partner-skill', 'Bad', 'Betly', 'Summary', 'data', 'partner', null)$$,
    '23514'),
  'partner skill without partner_provider is rejected');

select ok(
  pg_temp.raises_sqlstate(
    $$insert into amux.marketplace_skills (slug, display_name, publisher, summary, category, visibility, partner_provider)
      values ('bad-public-skill', 'Bad', 'TeamClu', 'Summary', 'data', 'public', 'betly')$$,
    '23514'),
  'public skill with partner_provider is rejected');

-- 5. Seed one public skill and one partner skill, both published.
insert into amux.marketplace_skills (
  id, slug, display_name, publisher, summary, category, status, latest_version, visibility, partner_provider
) values
  ('00000000-0000-4000-8000-000000000792', 'pub-visible-test', 'Pub Skill', 'TeamClu', 'Public', 'general', 'published', 1, 'public', null),
  ('00000000-0000-4000-8000-000000000793', 'betly-hidden-test', 'Betly Skill', 'Betly', 'Partner only', 'data', 'published', 1, 'partner', 'betly');

insert into amux.marketplace_skill_versions (
  skill_id, version, content_hash, size, object_path, changelog, summary, published_at, created_by
) values
  ('00000000-0000-4000-8000-000000000792', 1, repeat('a', 64), 10, 'marketplace/blobs/sha256/aa/aa/' || repeat('a', 64), 'init', 'Public', now(), 'marketplace-admin'),
  ('00000000-0000-4000-8000-000000000793', 1, repeat('b', 64), 10, 'marketplace/blobs/sha256/bb/bb/' || repeat('b', 64), 'init', 'Partner only', now(), 'partner:betly');

-- 6. Authenticated users see public skills/versions, NEVER partner skills/versions.
set local role authenticated;
select ok(
  exists (select 1 from amux.marketplace_skills where slug = 'pub-visible-test'),
  'authenticated sees published public marketplace skill');

select ok(
  not exists (select 1 from amux.marketplace_skills where slug = 'betly-hidden-test'),
  'authenticated cannot see published partner skill');

select ok(
  not exists (
    select 1 from amux.marketplace_skill_versions
    where skill_id = '00000000-0000-4000-8000-000000000793'
  ),
  'authenticated cannot see partner skill versions');

-- 7. authenticated has NO table privilege on partner_* tables or consume_handoff_flow.
select ok(
  not has_table_privilege('authenticated', 'amux.partners', 'SELECT')
  and not has_table_privilege('authenticated', 'amux.partner_capability_packs', 'SELECT')
  and not has_table_privilege('authenticated', 'amux.partner_capability_pack_skills', 'SELECT')
  and not has_table_privilege('authenticated', 'amux.partner_capability_pack_connectors', 'SELECT')
  and not has_table_privilege('authenticated', 'amux.partner_capability_pack_revisions', 'SELECT'),
  'authenticated has no SELECT privilege on partner tables');

select ok(
  not has_function_privilege('authenticated', 'amux.consume_handoff_flow(text)', 'EXECUTE')
  and not has_function_privilege('anon', 'amux.consume_handoff_flow(text)', 'EXECUTE'),
  'anon and authenticated cannot execute amux.consume_handoff_flow');

reset role;

-- 8. service_role can manage partner capability pack + children + revisions.
insert into amux.partner_capability_packs (
  id, provider, slug, display_name, summary, install_policy, auto_enable, revision
) values (
  '00000000-0000-4000-8000-000000000794',
  'betly', 'betly-core', 'Betly 智能体能力包', 'Betly data and ticket tools', 'org_required', true, 1
);

insert into amux.partner_capability_pack_skills (pack_id, skill_slug, pinned_version)
values ('00000000-0000-4000-8000-000000000794', 'betly-hidden-test', null);

insert into amux.partner_capability_pack_connectors (
  pack_id, connector_key, npm_package, locked_version, min_version, detect_bin,
  detect_args, login_check_args, login_args, bootstrap_login_args, runtime_env, login_mode
) values (
  '00000000-0000-4000-8000-000000000794',
  'betly-cli', '@betly/cli', '0.2.0', '0.2.0', 'betly',
  '["--version"]'::jsonb, '["whoami"]'::jsonb, '["login"]'::jsonb,
  '["login", "--from-grant-stdin"]'::jsonb, '{"BETLY_NO_UPDATE_CHECK": "1"}'::jsonb, 'browser'
);

insert into amux.partner_capability_pack_revisions (pack_id, revision, snapshot, changelog)
values ('00000000-0000-4000-8000-000000000794', 1, '{"slug":"betly-core"}'::jsonb, 'initial release');

select is(
  (select count(*)::int from amux.partner_capability_pack_connectors where pack_id = '00000000-0000-4000-8000-000000000794'),
  1,
  'partner capability pack connector inserted with bootstrap_login_args and runtime_env');

-- 9. Invalid install_policy and invalid semver are rejected by CHECK constraints.
select ok(
  pg_temp.raises_sqlstate(
    $$insert into amux.partner_capability_packs (provider, slug, display_name, install_policy)
      values ('betly', 'bad-policy', 'Bad', 'forced')$$,
    '23514'),
  'invalid install_policy rejected');

select ok(
  pg_temp.raises_sqlstate(
    $$insert into amux.partner_capability_pack_connectors (
        pack_id, connector_key, npm_package, locked_version, min_version, detect_bin
      ) values (
        '00000000-0000-4000-8000-000000000794', 'bad-ver', '@betly/cli', '^0.2.0', '0.2.0', 'betly'
      )$$,
    '23514'),
  'semver range in locked_version rejected');

-- 10. amux.consume_handoff_flow returns connectorBootstrap once and wipes it in DB.
insert into amux.sso_flows (
  state, provider, kind, org_id, exchange_code_hash, payload, expires_at
) values (
  'state-boot-1',
  'betly',
  'handoff',
  '00000000-0000-4000-8000-000000000791',
  'hash-boot-1',
  '{"tenantId":"t1","subject":"s1","role":"member","willProvisionOrg":false,"connectorBootstrap":[{"connectorKey":"betly-cli","grant":"secret-grant-once"}]}'::jsonb,
  now() + interval '3 minutes'
);

create temp table consumed as
  select * from amux.consume_handoff_flow('hash-boot-1');

select is(
  (select payload->'connectorBootstrap'->0->>'grant' from consumed),
  'secret-grant-once',
  'consume_handoff_flow returns connectorBootstrap once to caller');

select ok(
  (select not (payload ? 'connectorBootstrap') and consumed_at is not null
   from amux.sso_flows where state = 'state-boot-1'),
  'consume_handoff_flow atomically wipes connectorBootstrap from sso_flows in DB');

-- 11. Re-consuming the same code returns 0 rows.
select is(
  (select count(*)::int from amux.consume_handoff_flow('hash-boot-1')),
  0,
  're-consuming already consumed handoff flow returns 0 rows');

-- 12. Expired handoff flow cannot be consumed.
insert into amux.sso_flows (
  state, provider, kind, org_id, exchange_code_hash, payload, expires_at
) values (
  'state-boot-expired',
  'betly',
  'handoff',
  '00000000-0000-4000-8000-000000000791',
  'hash-boot-expired',
  '{"tenantId":"t1","subject":"s1","role":"member","willProvisionOrg":false,"connectorBootstrap":[{"connectorKey":"betly-cli","grant":"expired-grant"}]}'::jsonb,
  now() - interval '1 second'
);

select is(
  (select count(*)::int from amux.consume_handoff_flow('hash-boot-expired')),
  0,
  'expired handoff flow is not consumed');

select * from finish();
rollback;
