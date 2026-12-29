-- Preserve the historical SECURITY DEFINER owner and caller ACL.
-- Keep the Stage 1 explicit-user helper private and independent of this RPC.
create or replace function amux.caller_app_access(p_app_id uuid)
returns table (level text, delegated boolean, is_creator boolean)
language sql
stable
security definer
set search_path = amux, public, auth
as $$
  with app as (
    select a.id, a.org_id, a.created_by_user_id
      from amux.apps a
     where a.id = p_app_id
       and auth.uid() is not null
       and exists (
         select 1
           from amux.actors x
           join amux.teams t on t.id = x.team_id
          where x.user_id = auth.uid()
            and t.oid = a.org_id
       )
  ),
  direct as (
    select max(r) as r from (
      select 3 as r from app where app.created_by_user_id = auth.uid()
      union all
      select case g.level when 'admin' then 3 when 'write' then 2 when 'read' then 1 end
        from amux.app_grants g
       where g.app_id = p_app_id
         and g.principal_user_id = auth.uid()
    ) s
  ),
  via as (
    select max(r) as r from (
      select 3 as r
        from app
        join amux.app_delegations d on d.principal_user_id = app.created_by_user_id
       where d.delegate_user_id = auth.uid()
      union all
      select case g.level when 'admin' then 3 when 'write' then 2 when 'read' then 1 end
        from amux.app_delegations d
        join amux.app_grants g on g.principal_user_id = d.principal_user_id
       where d.delegate_user_id = auth.uid()
         and g.app_id = p_app_id
    ) s
  ),
  out as (
    select
      case greatest(coalesce(direct.r, 0), coalesce(via.r, 0))
        when 3 then 'admin' when 2 then 'write' when 1 then 'read'
      end as level,
      coalesce(via.r, 0) > coalesce(direct.r, 0) as delegated,
      coalesce(app.created_by_user_id = auth.uid(), false) as is_creator
    from app, direct, via
  )
  select level, delegated, is_creator from out where level is not null
$$;
