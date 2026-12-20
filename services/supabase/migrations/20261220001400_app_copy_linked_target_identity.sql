-- Use the same trusted person links and identity restrictions as team switch
-- for target placement only. Source membership and direct app admin still
-- have to belong to the authenticated source account.
create function amux.app_copy_target_identities(p_user uuid)
returns setof uuid language sql stable set search_path = '' as $$
  select i.id from amux.person_identities(p_user) as i(id)
  where (not amux.staff_only() or amux.is_teamclu_identity(i.id))
    and (i.id = p_user or not amux.is_support_account(i.id));
$$;

revoke all on function amux.app_copy_target_identities(uuid)
  from public, anon, authenticated, service_role;

create or replace function amux.app_copy_placement(p_user uuid, p_app uuid, p_team uuid)
returns table (actor_id uuid, org_id uuid)
language plpgsql security definer set search_path = '' as $$
declare source_team uuid;
begin
  if not amux.app_copy_can_source(p_user, p_app) then return; end if;
  select l.team_id into source_team from amux.app_links l where l.app_id = p_app for share;
  if source_team is null or source_team = p_team then return; end if;
  return query select actor.id, team.oid
    from amux.actors actor
    join amux.members m on m.id = actor.id
    join amux.teams team on team.id = actor.team_id
    where actor.user_id in (select amux.app_copy_target_identities(p_user))
      and actor.actor_type = 'member'
      and m.status = 'active' and team.id = p_team and team.oid is not null
    order by (actor.user_id = p_user) desc, actor.created_at, actor.id
    limit 1 for share of actor, m, team;
end;
$$;

create or replace function amux.app_copy_targets(p_user uuid, p_app uuid, p_after uuid, p_limit integer)
returns table (id uuid, name text)
language plpgsql security definer set search_path = '' as $$
begin
  if not amux.app_copy_can_source(p_user, p_app) then
    raise exception using errcode = 'P0002', message = 'app_copy_source_not_found';
  end if;
  return query select t.id, t.name from amux.teams t
    join amux.app_links l on l.app_id = p_app and l.team_id <> t.id
    where t.oid is not null and (p_after is null or t.id > p_after)
      and exists (
        select 1 from amux.actors a join amux.members m on m.id = a.id
        where a.team_id = t.id and a.actor_type = 'member' and m.status = 'active'
          and a.user_id in (select amux.app_copy_target_identities(p_user))
      )
    order by t.id limit least(101, greatest(1, p_limit));
end;
$$;

create or replace function amux.app_copy_publish(p_id uuid, p_token uuid)
returns amux.app_copy_jobs language plpgsql security definer set search_path = '' as $$
declare job amux.app_copy_jobs%rowtype;
declare placement record;
declare source amux.apps%rowtype;
declare target_user_id uuid;
begin
  select * into job from amux.app_copy_jobs
    where id = p_id and lease_token = p_token and lease_until > clock_timestamp()
      and status = 'running' and stage = 'verified' for update;
  if not found then
    raise exception using errcode = '55000', message = 'app_copy_lease_lost';
  end if;
  select * into placement from amux.app_copy_placement(job.user_id, job.source_app_id, job.target_team_id);
  if not found or (placement.actor_id, placement.org_id) is distinct from (job.target_actor_id, job.target_org_id) then
    raise exception using errcode = '42501', message = 'app_copy_not_authorized';
  end if;
  -- Placement locked the selected actor. The target creator uses that actor's
  -- organization identity, while the job remains owned by the source caller.
  select a.user_id into strict target_user_id from amux.actors a where a.id = placement.actor_id;
  select * into strict source from amux.apps a where a.id = job.source_app_id;
  perform amux.app_copy_assert_source_type(source.type, source.deployed_type);
  perform amux.app_copy_assert_resources('verified', job.resources, job.source_type);
  if (source.type, source.org_id::text, source.slug) is distinct from
    (job.source_type, job.resources->>'sourceOrgId', job.resources->>'sourceSlug') then
    raise exception using errcode = '22023', message = 'app_copy_source_changed';
  end if;
  if job.lease_until <= clock_timestamp() then
    raise exception using errcode = '55000', message = 'app_copy_lease_lost';
  end if;
  insert into amux.workspaces (id, team_id, created_by_member_id, name)
    values (job.target_workspace_id, job.target_team_id, job.target_actor_id, 'app-' || job.target_app_id::text);
  -- Existing triggers populate the TeamClu app link and forge projection.
  insert into amux.apps (id, team_id, org_id, created_by_actor_id, created_by_user_id, workspace_id,
    name, slug, type, visibility, function_naming_mode, provision_status, git_remote_url, git_auth_kind)
    values (job.target_app_id, job.target_team_id, job.target_org_id, job.target_actor_id, target_user_id,
      job.target_workspace_id, job.name, job.target_slug, job.source_type, 'personal', 'app_code',
      'ready', job.resources->>'remoteUrl', 'gitea_deploy_key');
  update amux.app_copy_jobs set status = 'succeeded', stage = 'complete', lease_token = null,
    lease_until = null, error_code = null where id = p_id returning * into job;
  return job;
end;
$$;
