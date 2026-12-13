-- amux.app_org_catalog(app_id): the app's org name and role catalog, for
-- whoever can see the app (#2404).
--
-- FC used to read public.orgs and public.roles with the caller's token,
-- relying on their RLS to let any org member through. That holds for this
-- repo's own policies (orgs: id = current_org_id(); roles:
-- is_org_member(org_id)), but not everywhere: Belayo shares its database with
-- saas-mono, whose policies on those two tables only let org admins read.
-- A non-admin caller there — an agent, say — read no org row and got
-- 503 app_org_unavailable, and an empty catalog, so every role code in an
-- app's access rules was "unknown". Even here, a caller whose JWT org differs
-- from the app's org read no org row.
--
-- The gate is the one the app itself has: the caller sees the app
-- (amux.caller_apps(), which already requires membership of the app's org).
-- Returns null when the caller does not see it; otherwise
--   { "organization": {"id","name"} | null, "roles": [{id,code,name,status,is_system,sort}, ...] }
-- with roles in sort order, inactive ones included (FC filters).
--
-- Idempotent: create or replace.

create or replace function amux.app_org_catalog(p_app_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = amux, public, auth
as $$
declare
  v_org_id uuid;
  v_org jsonb;
  v_roles jsonb;
begin
  if not exists (select 1 from amux.caller_apps() c where c.app_id = p_app_id) then
    return null;
  end if;

  select a.org_id into v_org_id from amux.apps a where a.id = p_app_id;
  if v_org_id is null then
    return jsonb_build_object('organization', null, 'roles', '[]'::jsonb);
  end if;

  select jsonb_build_object('id', o.id, 'name', o.name)
    into v_org
    from public.orgs o
   where o.id = v_org_id;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', r.id, 'code', r.code, 'name', r.name, 'status', r.status,
           'is_system', r.is_system, 'sort', r.sort)
         order by r.sort, r.code), '[]'::jsonb)
    into v_roles
    from public.roles r
   where r.org_id = v_org_id;

  return jsonb_build_object('organization', v_org, 'roles', v_roles);
end;
$$;

comment on function amux.app_org_catalog(uuid) is
  'The app''s org {id,name} and its role catalog, for a caller who sees the app (caller_apps); null otherwise. Independent of the RLS on public.orgs/public.roles, which differs on Belayo (#2404).';

revoke all on function amux.app_org_catalog(uuid) from public, anon;
grant execute on function amux.app_org_catalog(uuid) to authenticated, service_role;
