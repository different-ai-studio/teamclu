begin;
select plan(12);

select has_column('amux', 'apps', 'infra_profile', 'apps record the cloud account they live in');
select col_is_null('amux', 'apps', 'infra_profile', 'null is the deployment default account');
select has_trigger('amux', 'apps', 'guard_app_infra_profile', 'only the platform can place an app');
select has_trigger('amux', 'app_lifecycle_operations', 'snapshot_app_infra_profile', 'lifecycle snapshots carry the account');

-- ── the check constraint ─────────────────────────────────────────────────
insert into public.orgs(id, name) values ('00000000-0000-0000-0612-000000000005', 'Infra profile org');
insert into amux.teams(id, slug, name, oid)
values ('00000000-0000-0000-0612-000000000001', 'infra-profile-test', 'Infra profile', '00000000-0000-0000-0612-000000000005');
insert into auth.users(id, email, aud, role, instance_id)
values ('00000000-0000-0000-0612-000000000004', 'infra-profile@teamclu.test', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000');
insert into amux.actors(id, team_id, actor_type, user_id, display_name)
values ('00000000-0000-0000-0612-000000000002', '00000000-0000-0000-0612-000000000001', 'member', '00000000-0000-0000-0612-000000000004', 'Owner');
insert into amux.members(id, status) values ('00000000-0000-0000-0612-000000000002', 'active');
insert into amux.apps(id, team_id, created_by_actor_id, name, slug, type, org_id)
values ('00000000-0000-0000-0612-000000000003', '00000000-0000-0000-0612-000000000001', '00000000-0000-0000-0612-000000000002', 'Infra', 'infra-profile-test', 'static_web', '00000000-0000-0000-0612-000000000005');

select is((select infra_profile from amux.apps where id = '00000000-0000-0000-0612-000000000003'), null, 'a new app starts in the default account');
select lives_ok($$update amux.apps set infra_profile = 'banana' where id = '00000000-0000-0000-0612-000000000003'$$,
  'the platform can place an app');
select throws_like($$update amux.apps set infra_profile = 'default' where id = '00000000-0000-0000-0612-000000000003'$$,
  '%apps_infra_profile_check%', 'the default account is stored as null, never by name');
select throws_like($$update amux.apps set infra_profile = 'Bad Name' where id = '00000000-0000-0000-0612-000000000003'$$,
  '%apps_infra_profile_check%', 'profile names are lowercase identifiers');

-- ── the lifecycle snapshot ───────────────────────────────────────────────
insert into amux.app_lifecycle_operations(app_id, kind, snapshot)
values ('00000000-0000-0000-0612-000000000003', 'undeploy', jsonb_build_object('appId', '00000000-0000-0000-0612-000000000003'));
select is((select snapshot->>'infraProfile' from amux.app_lifecycle_operations where app_id = '00000000-0000-0000-0612-000000000003'),
  'banana', 'an operation remembers the account its resources are in');

-- ── the guard, as a PostgREST caller sees it ─────────────────────────────
-- Exercised on a scratch table so row-level security on amux.apps (which
-- decides WHICH rows a caller reaches) does not mask what the trigger does.
create temporary table infra_guard_probe (id int primary key, infra_profile text);
create trigger guard before insert or update of infra_profile on infra_guard_probe
  for each row execute function amux.guard_app_infra_profile();
insert into infra_guard_probe values (1, null);
grant all on infra_guard_probe to authenticated;

set local role authenticated;
select throws_ok($$update infra_guard_probe set infra_profile = 'banana' where id = 1$$,
  '42501', 'apps.infra_profile is written by the platform only', 'a client cannot move an app to another account');
select throws_ok($$insert into infra_guard_probe values (2, 'banana')$$,
  '42501', 'apps.infra_profile is written by the platform only', 'a client cannot create an app in another account');
select lives_ok($$insert into infra_guard_probe values (3, null)$$, 'a client still creates apps in the default place');
reset role;

select * from finish();
rollback;
