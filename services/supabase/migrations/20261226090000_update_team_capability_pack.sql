-- 能力包编辑：主表、技能、连接器在一个事务里替换。
--
-- 之前 FC 分几个请求做“先删子表再插入”，插入失败时旧的技能和连接器已经没了。
-- 一次函数调用就是一个事务，任何一步出错都整体回滚。
--
-- 参数为 null 表示不改这一项；空数组表示清空。
-- security invoker：仍由 owner/admin 的 RLS 决定能不能写。返回 false 表示
-- 包不存在，或者调用者没有权限。
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE, which rejects
-- transaction commands.

create or replace function amux.update_team_capability_pack(
  p_pack_id uuid,
  p_updated_by uuid,
  p_display_name text,
  p_summary text,
  p_skills jsonb,
  p_connectors jsonb
) returns boolean
language plpgsql security invoker
set search_path to 'public', 'amux' as $$
begin
  update amux.team_capability_packs
     set updated_by = p_updated_by,
         display_name = coalesce(p_display_name, display_name),
         summary = coalesce(p_summary, summary)
   where id = p_pack_id;
  if not found then
    return false;
  end if;

  if p_skills is not null then
    delete from amux.team_capability_pack_skills where pack_id = p_pack_id;
    insert into amux.team_capability_pack_skills (pack_id, skill_slug, skill_version)
    select p_pack_id, s.skill_slug, s.skill_version
      from jsonb_to_recordset(p_skills) as s(skill_slug text, skill_version integer);
  end if;

  if p_connectors is not null then
    delete from amux.team_capability_pack_connectors where pack_id = p_pack_id;
    insert into amux.team_capability_pack_connectors
      (pack_id, connector_key, npm_package, locked_version, detect_bin, detect_args,
       min_version, login_check_args, login_args, login_mode, source, registry_url)
    select p_pack_id, c.connector_key, c.npm_package, c.locked_version, c.detect_bin,
           c.detect_args, c.min_version, c.login_check_args, c.login_args, c.login_mode,
           c.source, c.registry_url
      from jsonb_to_recordset(p_connectors) as c(
        connector_key text, npm_package text, locked_version text, detect_bin text,
        detect_args jsonb, min_version text, login_check_args jsonb, login_args jsonb,
        login_mode text, source text, registry_url text
      );
  end if;

  return true;
end;
$$;

revoke all on function amux.update_team_capability_pack(uuid, uuid, text, text, jsonb, jsonb)
  from public, anon;
grant execute on function amux.update_team_capability_pack(uuid, uuid, text, text, jsonb, jsonb)
  to authenticated, service_role;
