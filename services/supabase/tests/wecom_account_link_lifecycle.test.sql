begin;
select plan(13);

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
  select count(*) = 6 and bool_and(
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
