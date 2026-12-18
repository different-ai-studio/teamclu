-- Joining a team by link (or self-joining a public team) makes the joiner
-- staff of the team's org, the way an email invite does.
--
-- 20261008020000 made claim_team_invite_legacy call ensure_member_identity, so
-- an invitee gets a public.users row at admin_type 2 in the team's org.
-- join_team_by_link (20261010120000) came two days later and only wrote the
-- actor and membership; join_public_team predates the model. A row-less
-- account that joined by link was a team member with no org identity: it read
-- as having no org (WeCom linking hidden, ineligible), was missing from the
-- partner staff list, and failed staff checks (is_org_staff_actor).
--
-- ensure_joiner_identity covers the account with no public.users row at all:
-- that account becomes the identity (ensure_member_identity's first-identity
-- branch). An account that already has a row, in this org or another, is left
-- as it is: a second identity is a new auth account, and these entry points
-- have no session handoff for it the way claim_team_invite does. That case is
-- unchanged by this migration.
--
-- join_team_by_link also runs it for a caller who is already a member, so an
-- account that joined before this fix is repaired by opening the link again.
-- Bodies carried forward from 20261010120000_team_join_links.sql and
-- 20260909010000_shared_org_not_self_joinable.sql.

create or replace function amux.ensure_joiner_identity(p_user_id uuid, p_org_id uuid)
returns void
language plpgsql
security definer
set search_path to amux, public, auth, extensions
as $$
begin
  if p_user_id is null or p_org_id is null
     or exists (select 1 from public.users u where u.id = p_user_id) then
    return;
  end if;
  perform amux.ensure_member_identity(p_user_id, p_org_id);
end;
$$;

comment on function amux.ensure_joiner_identity(uuid, uuid) is
  'For self-service team joins: gives an account with no public.users row its identity in the team''s org (admin_type 2) via ensure_member_identity. Accounts that already have a row are left alone.';

revoke all on function amux.ensure_joiner_identity(uuid, uuid) from public, anon, authenticated;
grant execute on function amux.ensure_joiner_identity(uuid, uuid) to service_role;

create or replace function amux.join_team_by_link(p_token text)
returns table (
  team_id uuid,
  actor_id uuid,
  display_name text,
  already_member boolean
)
language plpgsql
security definer
set search_path to amux, public, auth, extensions
as $$
declare
  v_user_id uuid := auth.uid();
  v_anon boolean;
  v_link amux.team_join_links%rowtype;
  v_status text;
  v_member uuid;
  v_name text;
  v_nickname text;
begin
  if v_user_id is null then
    raise exception 'join_team_by_link requires an authenticated user' using errcode = '42501';
  end if;
  select coalesce(is_anonymous, false) into v_anon from auth.users where id = v_user_id;
  if coalesce(v_anon, false) then
    raise exception 'anonymous users cannot join a team' using errcode = '42501';
  end if;

  select * into v_link from amux.team_join_links where token = p_token for update;
  if not found then
    raise exception 'link_not_found' using errcode = 'P0002';
  end if;
  v_status := amux.team_join_link_status(v_link.revoked_at, v_link.expires_at, v_link.max_uses, v_link.use_count);
  if v_status = 'revoked' then
    raise exception 'link_revoked' using errcode = 'P0001';
  elsif v_status = 'expired' then
    raise exception 'link_expired' using errcode = 'P0001';
  elsif v_status = 'exhausted' then
    raise exception 'link_exhausted' using errcode = 'P0001';
  end if;

  select a.id, a.display_name into v_member, v_name
    from amux.actors a
   where a.user_id = v_user_id
     and a.team_id = v_link.team_id
     and a.actor_type = 'member'
   limit 1;
  -- Joining is what makes them staff of the team's org, as an email invite
  -- does. An earlier link join skipped this; joining again repairs it.
  perform amux.ensure_joiner_identity(v_user_id, (select t.oid from amux.teams t where t.id = v_link.team_id));
  if v_member is not null then
    return query select v_link.team_id, v_member, v_name, true;
    return;
  end if;

  select nickname into v_nickname from public.users where id = v_user_id limit 1;
  v_member := gen_random_uuid();
  v_name := coalesce(nullif(btrim(v_nickname), ''), amux.resolve_caller_display_name(v_member));
  insert into amux.actors (id, team_id, actor_type, user_id, display_name, last_active_at)
  values (v_member, v_link.team_id, 'member', v_user_id, v_name, now());
  insert into amux.members (id, status) values (v_member, 'active');
  insert into amux.team_members (team_id, member_id, role)
  values (v_link.team_id, v_member, 'member');

  update amux.team_join_links
     set use_count = use_count + 1, updated_at = now()
   where id = v_link.id
     and (max_uses is null or use_count < max_uses);
  if not found then
    raise exception 'link_exhausted' using errcode = 'P0001';
  end if;

  return query select v_link.team_id, v_member, v_name, false;
end;
$$;


create or replace function amux.join_public_team(
  p_team_id uuid,
  p_default_org_id uuid default null
)
returns table(team_id uuid, team_name text, team_slug text, member_id uuid, role text, workspace_id uuid, workspace_name text)
language plpgsql
security definer
set search_path to 'amux', 'public', 'auth', 'extensions'
as $function$
declare
  v_user_id uuid := auth.uid();
  v_team amux.teams%rowtype;
  v_member_id uuid;
  v_workspace_id uuid;
  v_workspace_name text;
  v_nickname text;
  v_display_name text;
  v_is_anonymous boolean;
  v_caller_org uuid;
begin
  if v_user_id is null then
    raise exception 'join_public_team requires an authenticated user' using errcode = '42501';
  end if;
  select coalesce(is_anonymous, false) into v_is_anonymous from auth.users where id = v_user_id;
  if coalesce(v_is_anonymous, false) then
    raise exception 'anonymous users cannot join a team' using errcode = '42501';
  end if;
  select * into v_team from amux.teams where id = p_team_id;
  if not found then raise exception 'team not found' using errcode = 'P0002'; end if;
  if v_team.visibility is distinct from 'public' then
    raise exception 'team is not a joinable public team' using errcode = '42501';
  end if;

  -- 已经是成员就放行（幂等），否则必须同 org。
  select a.id into v_member_id from amux.actors a where a.user_id = v_user_id and a.team_id = p_team_id limit 1;
  if v_member_id is null then
    v_caller_org := amux.current_org_id();
    if v_team.oid is null or v_caller_org is null or v_team.oid is distinct from v_caller_org then
      raise exception 'team belongs to another organization' using errcode = '42501';
    end if;

    -- 共享租户：所有手机号注册的账号都落在这个 org，"同 org" 因此不构成归属。
    -- 只有它的员工才能自助入队；其他人走邀请。
    if p_default_org_id is not null
       and v_team.oid = p_default_org_id
       and not exists (select 1 from amux.caller_employee_orgs() as eo(org_id) where eo.org_id = v_team.oid)
    then
      raise exception 'the shared tenant''s teams are not self-joinable' using errcode = '42501';
    end if;

    perform amux.ensure_joiner_identity(v_user_id, v_team.oid);
    select nickname into v_nickname from public.users where id = v_user_id limit 1;
    v_member_id := gen_random_uuid();
    v_display_name := coalesce(
      nullif(btrim(v_nickname), ''),
      amux.resolve_caller_display_name(v_member_id)
    );
    insert into amux.actors (id, team_id, actor_type, user_id, display_name, last_active_at)
      values (v_member_id, p_team_id, 'member', v_user_id, v_display_name, now());
    insert into amux.members (id, status) values (v_member_id, 'active');
    insert into amux.team_members (team_id, member_id, role) values (p_team_id, v_member_id, 'member');
  end if;

  select w.id, w.name into v_workspace_id, v_workspace_name from amux.workspaces w
    where w.team_id = p_team_id order by w.created_at asc, w.id asc limit 1;
  return query select v_team.id, v_team.name, v_team.slug, v_member_id,
    case when exists (select 1 from amux.team_members tm where tm.team_id = p_team_id and tm.member_id = v_member_id and tm.role = 'owner') then 'owner' else 'member' end,
    v_workspace_id, v_workspace_name;
end;
$function$;

