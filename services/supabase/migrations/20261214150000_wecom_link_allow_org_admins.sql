-- Organization admins may link WeCom; owners still may not.
--
-- The first cut of verified-email linking (20261213120000) accepted only
-- accounts whose sole grant was the built-in member role. Org admins of a
-- WeCom-bound company are the people setting it up, so they are now eligible
-- as well. An owner (org/team owner grant, or the tenant's super admin
-- admin_type 3) can transfer the organization and stays excluded, as do
-- grants in any other organization, custom roles, platform operators and
-- support accounts.

create or replace function amux.wecom_email_account_is_eligible(p_user_id uuid, p_org_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select auth._wecom_auth_account_is_eligible(p_user_id, p_org_id)
  and exists (
    select 1 from public.users u
    where coalesce(u.auth_user_id, u.id) = p_user_id
      and u.org_id = p_org_id and u.deleted_at is null and u.admin_type = 2
  )
  and not amux.is_platform_operator(p_user_id)
  and not amux.is_support_account(p_user_id)
  and not exists (
    select 1 from amux.person_identities(p_user_id) as related(id)
    where related.id <> p_user_id
  )
  and not exists (
    select 1 from public.users u
    where coalesce(u.auth_user_id, u.id) = p_user_id
      and u.deleted_at is null and u.admin_type > 2
  )
  and not exists (
    select 1 from amux.org_roles_users grant_row
    join public.roles r on r.id = grant_row.role_id
    where grant_row.user_id = p_user_id and grant_row.status = 'active'
      and grant_row.deleted_at is null
      and (grant_row.expires_at is null or grant_row.expires_at > now())
      and r.status = 'active'
      and (grant_row.org_id <> p_org_id or not r.is_system or r.code not in ('member', 'admin'))
  )
  and not exists (
    select 1 from public.roles_users grant_row
    join public.roles r on r.id = grant_row.role_id
    where grant_row.user_id = p_user_id and grant_row.status = 'active'
      and (grant_row.expires_at is null or grant_row.expires_at > now())
      and r.status = 'active'
      and (grant_row.org_id <> p_org_id or not r.is_system or r.code not in ('member', 'admin'))
  )
  and not exists (
    select 1 from amux.actors a
    join amux.team_members tm on tm.member_id = a.id and tm.team_id = a.team_id
    join amux.members m on m.id = a.id
    join amux.teams t on t.id = a.team_id
    where a.user_id = p_user_id and m.status = 'active'
      and (t.oid is distinct from p_org_id or tm.role = 'owner')
  );
$$;

-- Whether the account owns the organization: the one case the linking page
-- and settings explain specifically instead of a generic refusal.
create function amux.wecom_account_is_org_owner(p_user_id uuid, p_org_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.users u
    where coalesce(u.auth_user_id, u.id) = p_user_id
      and u.org_id = p_org_id and u.deleted_at is null and u.admin_type = 3
  )
  or exists (
    select 1 from amux.org_roles_users grant_row
    join public.roles r on r.id = grant_row.role_id
    where grant_row.user_id = p_user_id and grant_row.org_id = p_org_id
      and grant_row.status = 'active' and grant_row.deleted_at is null
      and (grant_row.expires_at is null or grant_row.expires_at > now())
      and r.status = 'active' and r.is_system and r.code = 'owner'
  )
  or exists (
    select 1 from public.roles_users grant_row
    join public.roles r on r.id = grant_row.role_id
    where grant_row.user_id = p_user_id and grant_row.org_id = p_org_id
      and grant_row.status = 'active'
      and (grant_row.expires_at is null or grant_row.expires_at > now())
      and r.status = 'active' and r.is_system and r.code = 'owner'
  )
  or exists (
    select 1 from amux.actors a
    join amux.team_members tm on tm.member_id = a.id and tm.team_id = a.team_id
    join amux.members m on m.id = a.id
    join amux.teams t on t.id = a.team_id
    where a.user_id = p_user_id and m.status = 'active'
      and t.oid = p_org_id and tm.role = 'owner'
  );
$$;
revoke all on function amux.wecom_account_is_org_owner(uuid, uuid) from public, anon, authenticated;
grant execute on function amux.wecom_account_is_org_owner(uuid, uuid) to service_role;

-- Why a link flow whose mailbox has been proven was refused. Only callable
-- with that flow's proof, so it says nothing to someone who has not shown
-- control of the mailbox. Returns 'owner' or null.
create function amux.wecom_email_link_refusal(p_flow_id uuid, p_proof_hash text)
returns text
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_flow amux.wecom_email_link_flows%rowtype;
  v_users uuid[];
begin
  select f.* into v_flow from amux.wecom_email_link_flows f
   where f.id = p_flow_id and f.purpose = 'link'
     and f.proof_hash = p_proof_hash and f.expires_at > clock_timestamp();
  if not found or v_flow.verified_email is null then return null; end if;
  v_users := auth._wecom_email_candidates(v_flow.verified_email, false);
  if cardinality(v_users) <> 1 then return null; end if;
  if amux.wecom_account_is_org_owner(v_users[1], v_flow.org_id) then return 'owner'; end if;
  return null;
end
$$;
revoke all on function amux.wecom_email_link_refusal(uuid, text) from public, anon, authenticated;
grant execute on function amux.wecom_email_link_refusal(uuid, text) to service_role;
