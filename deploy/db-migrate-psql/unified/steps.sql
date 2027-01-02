-- Included inside the runner's DO block. All plan text is image-bound base64.
-- Preflight sees all pending files. Apply repeats every check at statement time.
declare
  mig constant name := 'teamclu_migration_owner';
  dev constant boolean := privileged = 'teamclu_dev_platform_function_owner';
  item jsonb;
  step jsonb;
  op text;
  sig text;
  planned text[] := '{}';
  fn record;
  protected boolean;
  schema_acl aclitem[];
  stmt text;
begin
  for item in select value from jsonb_array_elements(plans) loop
    if item->>'file' = any(recorded) then continue; end if;
    for step in select value from jsonb_array_elements(item->'steps') loop
      op := step->>'op';
      sig := step->>'sig';
      stmt := step->>'sql';
      if current_user <> mig or session_user <> 'teamclu_platform_admin' then
        raise exception 'unexpected migration identity';
      end if;
      if op = 'ordinary' then
        if writing then execute stmt; end if;
        continue;
      end if;
      select oid, proowner, proacl, prosecdef, prokind into fn from pg_catalog.pg_proc
        where oid = pg_catalog.to_regprocedure(sig);
      if op = 'create'
          or (op = 'replace' and fn.oid is null and not (sig = any(planned))
              and not (step->>'definer')::boolean) then
        if fn.oid is not null or sig = any(planned) then
          raise exception '%: function already exists %',item->>'file',sig;
        end if;
        planned := array_append(planned,sig);
        if writing then
          execute stmt;
          if not exists (select from pg_catalog.pg_proc where oid = to_regprocedure(sig)
              and proowner = mig::regrole and not prosecdef) then
            raise exception 'unexpected new function %',sig;
          end if;
        end if;
        continue;
      end if;
      if not writing and sig = any(planned) then
        protected := false;
      else
        if fn.oid is null or fn.prokind <> 'f' or
          (op = 'replace' and fn.prosecdef <> (step->>'definer')::boolean) then
          raise exception '%: function missing or kind changed %',item->>'file',sig;
        end if;
        protected := fn.proowner = to_regrole(privileged);
        if fn.proowner <> mig::regrole and
           (protected is not true or not fn.prosecdef or split_part(sig,'.',1) <> 'amux') then
          raise exception '%: unexpected function owner %',item->>'file',sig;
        end if;
      end if;
      if op in ('give','take') then
        if protected or not exists (select from pg_roles where rolname=privileged
            and not rolcanlogin and not rolsuper) then
          raise exception 'invalid helper owner or recipient %',sig;
        end if;
        stmt := format(case when op='give' then 'grant execute on function %s to %I'
                            else 'revoke execute on function %s from %I' end,sig,privileged);
      end if;
      if protected then
        if not (pg_has_role(session_user,privileged,'SET')
            and not pg_has_role(mig,privileged,'SET')
            and not pg_has_role(mig,'teamclu_platform_admin','SET')
            and not pg_has_role(mig,privileged,'USAGE')
            and not pg_has_role(mig,'teamclu_platform_admin','USAGE')
            -- An effective SET path must include the approved direct grant.
            -- Dev retains inherited business access. Prod's RDS management
            -- grant and the admin's self-grant are distinct PG17 rows.
            and exists (select from pg_auth_members m
                where m.roleid=privileged::regrole and m.member=session_user::regrole
                  and m.set_option and m.inherit_option=dev and not m.admin_option
                  and m.grantor=to_regrole(case when dev then 'teamclu_dev_dms_admin'
                                                else 'teamclu_platform_admin' end))
            and not exists (
              select from pg_auth_members m
              join pg_roles recipient on recipient.oid=m.member
              join pg_roles issuer on issuer.oid=m.grantor
              where m.roleid=privileged::regrole and not (
                (dev and issuer.rolname='teamclu_dev_dms_admin' and not m.admin_option
                  and ((recipient.rolname=session_user and m.inherit_option and m.set_option)
                    or (recipient.rolname='teamclu_platform_admin_stage' and not recipient.rolcanlogin
                        and m.inherit_option and not m.set_option)
                    or (recipient.rolname='teamclu_dev_dms_admin' and not m.set_option and not m.inherit_option)))
                or (not dev and recipient.rolname=session_user and issuer.rolname=session_user
                    and m.set_option and not m.admin_option and not m.inherit_option)
                or (issuer.oid=10 and m.admin_option and not m.inherit_option and not m.set_option
                    and recipient.rolname=case when dev then 'teamclu_dev_dms_admin'
                                               else 'teamclu_platform_admin' end)
              ))
            and exists (select from pg_roles where rolname=privileged and not rolcanlogin and not rolsuper)
            and has_schema_privilege(privileged,'amux','USAGE')
            and not has_schema_privilege(privileged,'amux','CREATE')
            and exists (select from pg_namespace where nspname='amux' and nspowner=mig::regrole)) then
          raise exception '%: invalid SET or schema rights %',item->>'file',sig;
        end if;
        if writing and op='replace' then
          select nspacl into schema_acl from pg_namespace where nspname='amux';
          execute format('grant create on schema amux to %I',privileged);
        end if;
        execute format('set local role %I',privileged);
        if current_user <> privileged then raise exception 'failed owner switch'; end if;
      end if;
      if writing then execute stmt; end if;
      if protected then
        set local role teamclu_migration_owner;
        if current_user <> mig then raise exception 'failed owner restore'; end if;
        if writing and op='replace' then
          execute format('revoke create on schema amux from %I',privileged);
          if has_schema_privilege(privileged,'amux','CREATE') or
             (select nspacl from pg_namespace where nspname='amux') is distinct from schema_acl then
            raise exception 'amux ACL drift';
          end if;
        end if;
      end if;
      if writing and not exists (select from pg_proc where oid=fn.oid and oid=to_regprocedure(sig)
          and proowner=fn.proowner and prosecdef=fn.prosecdef
          and (op in ('acl','give','take') or proacl is not distinct from fn.proacl)) then
        raise exception 'function identity or ACL drift %',sig;
      end if;
      if writing and op in ('give','take') and
         has_function_privilege(privileged,fn.oid,'EXECUTE') <> (op='give') then
        raise exception 'helper grant mismatch %',sig;
      end if;
    end loop;
  end loop;
end;
