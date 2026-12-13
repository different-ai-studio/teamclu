begin;

select plan(5);

insert into public.orgs (id, name)
values ('65ae0000-0000-4000-8000-000000000001', 'SSO Contact Org');

insert into amux.sso_org_bindings (provider, tenant_id, org_id)
select provider, 'sso-contact-tenant', '65ae0000-0000-4000-8000-000000000001'
from (values ('wecom'), ('dingtalk'), ('feishu')) as providers(provider);

create temp table sso_contact_users as
select provider, amux.ensure_sso_identity(provider, tenant_id, 'sso-contact-member') as user_id
from amux.sso_org_bindings
where org_id = '65ae0000-0000-4000-8000-000000000001';
grant select on sso_contact_users to authenticated;

update auth.users set phone = '15550100200'
where id = (select user_id from sso_contact_users where provider = 'wecom');

insert into auth.users (id, email, phone, aud, role, instance_id)
values
  ('65ae0000-0000-4000-8000-000000000011', 'peer@teamclu.wecom.example.test', '15550100201',
   'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
  ('65ae0000-0000-4000-8000-000000000012', 'outsider@example.test', '15550100202',
   'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000');

insert into amux.teams (id, slug, name)
values
  ('65ae0000-0000-4000-8000-000000000021', 'sso-contact-team', 'SSO Contact Team'),
  ('65ae0000-0000-4000-8000-000000000022', 'sso-contact-other-team', 'SSO Contact Other Team');

insert into amux.actors (id, team_id, actor_type, user_id, display_name)
select gen_random_uuid(), '65ae0000-0000-4000-8000-000000000021', 'member', user_id, provider
from sso_contact_users;

insert into amux.actors (id, team_id, actor_type, user_id, display_name)
values
  ('65ae0000-0000-4000-8000-000000000031', '65ae0000-0000-4000-8000-000000000021',
   'member', '65ae0000-0000-4000-8000-000000000011', 'Peer'),
  ('65ae0000-0000-4000-8000-000000000032', '65ae0000-0000-4000-8000-000000000022',
   'member', '65ae0000-0000-4000-8000-000000000012', 'Outsider');

insert into amux.members (id, status)
select id, 'active' from amux.actors
where team_id in ('65ae0000-0000-4000-8000-000000000021', '65ae0000-0000-4000-8000-000000000022');

insert into amux.team_members (team_id, member_id, role)
select team_id, id, 'member' from amux.actors
where team_id in ('65ae0000-0000-4000-8000-000000000021', '65ae0000-0000-4000-8000-000000000022');

select is(
  (select count(*) from sso_contact_users s join auth.users u on u.id = s.user_id
   where u.email = u.id::text || '@teamclu.' || s.provider),
  3::bigint,
  'all three SSO login identifiers remain present in Auth'
);

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"65ae0000-0000-4000-8000-000000000011","role":"authenticated"}';

select results_eq(
  $$select s.provider, d.user_email, d.user_phone
    from amux.actor_directory d join sso_contact_users s on s.user_id = d.user_id
    where d.team_id = '65ae0000-0000-4000-8000-000000000021'
    order by s.provider$$,
  $$values ('dingtalk'::text, null::text, null::text),
           ('feishu'::text, null::text, null::text),
           ('wecom'::text, null::text, '15550100200'::text)$$,
  'the shared team directory omits SSO placeholder addresses and retains phone'
);

select results_eq(
  $$select user_email, user_phone from amux.actor_directory
    where id = '65ae0000-0000-4000-8000-000000000031'$$,
  $$values ('peer@teamclu.wecom.example.test'::text, '15550100201'::text)$$,
  'the shared team directory retains genuine contact information'
);

select is_empty(
  $$select * from amux.actor_user_contact('65ae0000-0000-4000-8000-000000000012')$$,
  'calling the contact helper directly reveals nothing about a user outside the shared team'
);

select is_empty(
  $$select * from amux.actor_directory where id = '65ae0000-0000-4000-8000-000000000032'$$,
  'the unrelated team actor remains invisible'
);

select * from finish();
rollback;
