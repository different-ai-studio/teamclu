begin;
select plan(23);

insert into public.orgs(id,name) values ('b1b40000-0000-4000-8000-000000000001','WeCom lifecycle');
insert into amux.sso_org_bindings(provider,tenant_id,org_id)
values ('wecom','ww-lifecycle','b1b40000-0000-4000-8000-000000000001');

create function pg_temp.start_lifecycle(p_purpose text, p_user uuid default null, p_linked_at timestamptz default null)
returns uuid language sql as $$
  insert into amux.wecom_email_link_flows
    (tenant_id,subject,org_id,binding_created_at,created_at,expires_at,verified_email,proof_hash,initiated_by,purpose,target_linked_at)
  select tenant_id,'lifecycle-member',org_id,created_at,clock_timestamp(),now()+interval '10 min',
    'lifecycle@example.test',repeat('a',64),p_user,p_purpose,p_linked_at
  from amux.sso_org_bindings where tenant_id = 'ww-lifecycle'
  returning id;
$$;
create temp table test_account as
select user_id from amux.complete_wecom_email_link(pg_temp.start_lifecycle('link'),repeat('a',64));
select ok((select user_id is not null from test_account), 'verified account created');
create temp table sessions as select
  auth._mint_session((select user_id from test_account)) email_token,
  amux.sso_mint_session_for_binding((select user_id from test_account),
    (select verified_email_linked_at from amux.sso_identities where tenant_id = 'ww-lifecycle')) wecom_token;
select ok(
  exists (select 1 from amux.wecom_account_sessions),
  'WeCom exchange records the GoTrue session as WeCom-originated');
select throws_ok(
  format('select amux.sso_mint_session(%L)', (select user_id from test_account)),
  '42501', 'not an eligible SSO identity',
  'a legacy caller cannot mint an untracked verified WeCom session');

-- Exercise the same RPCs as Desktop startup and identity selection.
create function pg_temp.use_auth_session(p_user_id uuid, p_session_id uuid)
returns void language sql as $$
  select set_config('request.jwt.claims', jsonb_build_object(
    'sub', p_user_id, 'session_id', p_session_id, 'role', 'authenticated')::text, true);
$$;

insert into public.orgs(id,name)
values ('b1b40000-0000-4000-8000-000000000002', 'Linked organization');
insert into auth.users(id, email, aud, role, created_at, updated_at, instance_id)
values ('b1b40000-0000-4000-8000-000000000003', 'linked@example.test',
  'authenticated', 'authenticated', now(), now(), '00000000-0000-0000-0000-000000000000');
insert into public.users(id, auth_user_id, org_id, admin_type)
values ('b1b40000-0000-4000-8000-000000000003', 'b1b40000-0000-4000-8000-000000000003',
  'b1b40000-0000-4000-8000-000000000002', 2);
insert into public.email_users_links(email, user_id, org_id) values
  ('lifecycle@example.test', (select user_id from test_account), 'b1b40000-0000-4000-8000-000000000001'),
  ('lifecycle@example.test', 'b1b40000-0000-4000-8000-000000000003', 'b1b40000-0000-4000-8000-000000000002')
on conflict (user_id) do nothing;
insert into amux.teams(id, name, slug, oid)
values ('b1b40000-0000-4000-8000-000000000004', 'WeCom team', 'wecom-lifecycle',
  'b1b40000-0000-4000-8000-000000000001');
insert into amux.actors(team_id, actor_type, user_id, display_name)
select 'b1b40000-0000-4000-8000-000000000004', 'member', user_id, 'WeCom member' from test_account;

create temp table provenance(kind text primary key, user_id uuid, session_id uuid);
grant select, insert on provenance to authenticated;
insert into provenance
select s.kind, a.user_id, auth._wecom_minted_session_id(a.user_id, s.token)
from test_account a
cross join lateral (select 'email', email_token from sessions union all select 'wecom', wecom_token from sessions) s(kind, token);
create temp table derived_tokens(kind text primary key, token text);
grant select, insert on derived_tokens to authenticated;

select pg_temp.use_auth_session(user_id, session_id) from provenance where kind = 'wecom';
set local role authenticated;
insert into derived_tokens
select 'team', refresh_token from amux.switch_active_team('b1b40000-0000-4000-8000-000000000004');
reset role;
insert into provenance
select 'team', a.user_id, auth._wecom_minted_session_id(a.user_id, d.token)
from test_account a cross join derived_tokens d where d.kind = 'team';
select ok(
  exists (select 1 from amux.wecom_account_sessions w join provenance p using (session_id)
          where p.kind = 'team' and w.user_id = p.user_id and w.linked_at =
            (select i.verified_email_linked_at from amux.sso_identities i where i.tenant_id = 'ww-lifecycle')),
  'ordinary Desktop team activation inherits the original WeCom binding generation');

select pg_temp.use_auth_session(user_id, session_id) from provenance where kind = 'team';
set local role authenticated;
insert into derived_tokens
select 'identity', amux.mint_identity_session('b1b40000-0000-4000-8000-000000000003');
reset role;
insert into provenance
select 'identity', 'b1b40000-0000-4000-8000-000000000003',
  auth._wecom_minted_session_id('b1b40000-0000-4000-8000-000000000003', token)
from derived_tokens where kind = 'identity';
select ok(
  exists (select 1 from amux.wecom_account_sessions w join provenance p using (session_id)
          where p.kind = 'identity' and w.derived_user_id = p.user_id
            and w.user_id = (select user_id from test_account)),
  'an identity switch from a derived session retains the root binding and the actual session owner');

select pg_temp.use_auth_session(user_id, session_id) from provenance where kind = 'email';
set local role authenticated;
insert into derived_tokens
select 'email-team', refresh_token from amux.switch_active_team('b1b40000-0000-4000-8000-000000000004');
reset role;
insert into provenance
select 'email-team', a.user_id, auth._wecom_minted_session_id(a.user_id, d.token)
from test_account a cross join derived_tokens d where d.kind = 'email-team';
select ok(
  exists(select 1 from provenance where kind = 'email-team' and session_id is not null)
  and not exists(select 1 from amux.wecom_account_sessions w join provenance p using (session_id)
                  where p.kind in ('email', 'email-team')),
  'independently authenticated email sessions and their descendants keep separate provenance');

create temp table flows as select
  pg_temp.start_lifecycle('link') as old_flow,
  pg_temp.start_lifecycle('unlink', (select user_id from test_account),
    (select verified_email_linked_at from amux.sso_identities where tenant_id = 'ww-lifecycle')) as unlink_flow;

select is(
  (select result from amux.complete_wecom_email_link((select unlink_flow from flows), repeat('a',64))),
  'invalid_proof', 'unlink proof cannot create a login link');
select is(
  amux.unlink_wecom_account(gen_random_uuid(),(select unlink_flow from flows),repeat('a',64)),
  false, 'another account cannot unlink the binding');
select is(
  amux.unlink_wecom_account((select user_id from test_account),(select unlink_flow from flows),repeat('a',64)),
  true, 'the owner with a current mailbox proof can unlink');
select is(
  (select count(*) from amux.sso_identities where tenant_id = 'ww-lifecycle'),
  0::bigint, 'sign-in readers no longer find that binding');
select ok(
  exists(select 1 from auth.refresh_tokens where token = (select email_token from sessions) and not revoked)
  and not exists(select 1 from auth.refresh_tokens where token = (select wecom_token from sessions) and not revoked),
  'unlink ends the WeCom refresh session but preserves the email session');
select is((
  select count(*) from auth.sessions s join provenance p on p.session_id = s.id
  where p.kind in ('wecom', 'team', 'identity')
), 0::bigint, 'unlink deletes the original login and both derived Auth sessions');
select is((
  select count(*) from auth.refresh_tokens r join provenance p using (session_id)
  where p.kind in ('wecom', 'team', 'identity') and not r.revoked
), 0::bigint, 'no WeCom-derived refresh token remains usable');
select is((
  select count(distinct p.session_id) from auth.refresh_tokens r join provenance p using (session_id)
  where p.kind in ('email', 'email-team') and not r.revoked
), 2::bigint, 'the independent email login and its derived team session survive');

select pg_temp.use_auth_session(user_id, session_id) from provenance where kind = 'team';
select throws_ok(
  $$select amux.switch_active_team('b1b40000-0000-4000-8000-000000000004')$$,
  '42501', 'source Auth session is no longer active', 'an old team access token cannot mint a fresh session after unlink');
select throws_ok(
  $$select amux.mint_identity_session('b1b40000-0000-4000-8000-000000000003')$$,
  '42501', 'source Auth session is no longer active', 'an old access token cannot switch to another identity after unlink');
select pg_temp.use_auth_session(user_id, session_id) from provenance where kind = 'email';
set local role authenticated;
insert into derived_tokens
select 'email-identity', amux.mint_identity_session('b1b40000-0000-4000-8000-000000000003');
reset role;
select ok((select token is not null from derived_tokens where kind = 'email-identity'),
  'an independent email login can still switch identity after unlink');
select ok(not has_function_privilege('authenticated','amux.mint_session_with_wecom_origin(uuid)','execute'),
  'clients cannot invoke the private mint helper directly');

select is(
  (select result from amux.complete_wecom_email_link((select old_flow from flows),repeat('a',64))),
  'invalid_proof', 'pending proof from before unlink cannot restore the link');
select throws_ok(
  $$select amux.ensure_sso_identity('wecom','ww-lifecycle','lifecycle-member')$$,
  '42501','WeCom identity requires verified mailbox linking',
  'legacy sign-in does not recreate an unlinked identity');
select ok(
  not has_function_privilege('authenticated','amux.unlink_wecom_account(uuid,uuid,text)','execute'),
  'clients cannot invoke the unlink transaction directly');
select ok((
  select count(*) = 7 and bool_and(
    p.prosecdef and
    not has_function_privilege('anon', p.oid, 'execute') and
    not has_function_privilege('authenticated', p.oid, 'execute') and
    not has_function_privilege('service_role', p.oid, 'execute') and
    not exists (
      select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
      where acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
    )
  )
  from pg_proc p
  where p.pronamespace = 'auth'::regnamespace and left(p.proname, 7) = '_wecom_'
), 'the private WeCom Auth boundary is inaccessible to API and PUBLIC roles');
select ok(
  not exists (
    select 1 from pg_roles r
    cross join unnest(array[
      'amux.wecom_email_link_flows'::regclass, 'amux.wecom_email_link_challenges'::regclass,
      'amux.wecom_revoked_subjects'::regclass, 'amux.wecom_account_sessions'::regclass
    ]) as private_relation(oid)
    where r.rolname in ('teamclu_dev_ops_mcp_reader', 'teamclu_prod_ops_mcp_reader')
      and has_any_column_privilege(r.oid, private_relation.oid, 'select')
  ),
  'a configured Ops business reader cannot read WeCom verification state');
select * from finish();
rollback;
