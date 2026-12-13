-- 20261213170000_app_org_catalog: amux.app_org_catalog(app_id) gives the
-- app's org and role catalog to whoever sees the app, independently of the
-- RLS on public.orgs / public.roles (#2404: on Belayo those carry saas-mono's
-- admin-only policies).
begin;

create or replace function pg_temp.as_user(p_user uuid)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
                     json_build_object('sub', p_user::text, 'role', 'authenticated')::text,
                     true);
  perform set_config('role', 'authenticated', true);
end;
$$;

select plan(9);

-- ── fixtures (session role) ───────────────────────────────────────────────
-- Org A: team A1 (creator, agent G). Org B: team B1 (stranger).
insert into public.orgs (id, name) values
  ('00000000-0000-0000-2404-0000000000fa', 'Catalog org A'),
  ('00000000-0000-0000-2404-0000000000fb', 'Catalog org B');

insert into auth.users (id, email, aud, role, instance_id) values
  ('00000000-0000-0000-2404-000000000101', 'c2404-creator@teamclu.test',  'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('00000000-0000-0000-2404-000000000104', 'c2404-stranger@teamclu.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000');

insert into amux.teams (id, slug, name, oid) values
  ('00000000-0000-0000-2404-0000000000a1', 'c2404-a1', 'Catalog A1', '00000000-0000-0000-2404-0000000000fa'),
  ('00000000-0000-0000-2404-0000000000b1', 'c2404-b1', 'Catalog B1', '00000000-0000-0000-2404-0000000000fb');

insert into amux.actors (id, team_id, actor_type, user_id, display_name) values
  ('00000000-0000-0000-2404-000000000201', '00000000-0000-0000-2404-0000000000a1', 'member', '00000000-0000-0000-2404-000000000101', 'Creator'),
  ('00000000-0000-0000-2404-000000000204', '00000000-0000-0000-2404-0000000000b1', 'member', '00000000-0000-0000-2404-000000000104', 'Stranger');
insert into amux.members (id, status) values
  ('00000000-0000-0000-2404-000000000201', 'active'),
  ('00000000-0000-0000-2404-000000000204', 'active');

insert into public.roles (id, name, code, org_id, status, sort) values
  ('00000000-0000-0000-2404-000000000401', 'Manager', 'c2404_manager', '00000000-0000-0000-2404-0000000000fa', 'active', 20),
  ('00000000-0000-0000-2404-000000000402', 'Retired', 'c2404_retired', '00000000-0000-0000-2404-0000000000fa', 'inactive', 10),
  ('00000000-0000-0000-2404-000000000403', 'Foreign', 'c2404_foreign', '00000000-0000-0000-2404-0000000000fb', 'active', 10);

insert into amux.apps (id, team_id, created_by_actor_id, name, slug, type, org_id, visibility) values
  ('00000000-0000-0000-2404-000000000301', '00000000-0000-0000-2404-0000000000a1',
   '00000000-0000-0000-2404-000000000201', 'Catalog app', 'c2404-app', 'static_web',
   '00000000-0000-0000-2404-0000000000fa', 'personal');

-- Belayo: public.orgs / public.roles readable by org admins only. Replace
-- every SELECT policy on them with one nobody here passes.
do $$
declare p record;
begin
  for p in select policyname, tablename from pg_policies
            where schemaname = 'public' and tablename in ('orgs', 'roles')
  loop
    execute format('drop policy %I on public.%I', p.policyname, p.tablename);
  end loop;
end;
$$;
create policy c2404_admin_only on public.orgs for select using (false);
create policy c2404_admin_only on public.roles for select using (false);

select ok(has_function_privilege('authenticated', 'amux.app_org_catalog(uuid)', 'execute'),
          'signed-in users can read an app''s catalog');
select ok(not has_function_privilege('anon', 'amux.app_org_catalog(uuid)', 'execute'),
          'anonymous callers cannot');

-- ── the creator, who cannot read public.orgs / public.roles directly ──────

select pg_temp.as_user('00000000-0000-0000-2404-000000000101');
select is((select count(*)::int from public.orgs where id = '00000000-0000-0000-2404-0000000000fa'), 0,
          'precondition: the org row is hidden from the caller, as on Belayo');
select is(amux.app_org_catalog('00000000-0000-0000-2404-000000000301') -> 'organization',
          '{"id": "00000000-0000-0000-2404-0000000000fa", "name": "Catalog org A"}'::jsonb,
          'the catalog still names the app''s org');
select is((select array_agg(r ->> 'code' order by ord)
             from jsonb_array_elements(amux.app_org_catalog('00000000-0000-0000-2404-000000000301') -> 'roles')
                  with ordinality as e(r, ord)
            where r ->> 'code' like 'c2404%'),
          array['c2404_retired', 'c2404_manager'],
          'and lists that org''s roles (not another org''s), inactive included, in sort order');
select is((select r ->> 'status'
             from jsonb_array_elements(amux.app_org_catalog('00000000-0000-0000-2404-000000000301') -> 'roles') r
            where r ->> 'code' = 'c2404_retired'), 'inactive',
          'each role carries its status');
select ok(amux.app_org_catalog('00000000-0000-0000-2404-0000000003ff') is null,
          'an unknown app gives null');
reset role;

-- ── a member of another org, who does not see the app ─────────────────────

select pg_temp.as_user('00000000-0000-0000-2404-000000000104');
select ok(amux.app_org_catalog('00000000-0000-0000-2404-000000000301') is null,
          'a caller who does not see the app gets null, not its org''s catalog');
reset role;

select ok((select p.prosecdef from pg_proc p where p.oid = 'amux.app_org_catalog(uuid)'::regprocedure),
          'app_org_catalog is security definer');

select * from finish();
rollback;
