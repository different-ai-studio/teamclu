-- Scope restoration to a team actor and disambiguate the output column path.
create or replace function amux.amuxc_restore_document_trash(
  p_team_id uuid,
  p_trash_id uuid,
  p_actor_id uuid,
  p_dest_path text
) returns table(path text, version integer, change_seq bigint)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_trash   amux.amuxc_document_trash%rowtype;
  v_file    amux.amuxc_files%rowtype;
  v_seq     bigint;
  v_new_ver int;
begin
  if not exists (select from amux.actors a where a.id=p_actor_id and a.team_id=p_team_id) then
    raise exception 'wrong team' using errcode='42501';
  end if;
  if p_dest_path is null or p_dest_path not like 'documents/%' then
    raise exception 'restore path must be under documents/' using errcode = 'P0400';
  end if;

  select * into v_trash
    from amux.amuxc_document_trash
   where id = p_trash_id
     and team_id = p_team_id
   for update;

  if not found then
    raise exception 'trash item not found' using errcode = 'P0404';
  end if;
  if v_trash.restored_at is not null or v_trash.purged_at is not null then
    raise exception 'trash item is no longer recoverable' using errcode = 'P0410';
  end if;
  if v_trash.expires_at <= now() then
    update amux.amuxc_document_trash set purged_at = now() where id = v_trash.id;
    raise exception 'trash item has expired' using errcode = 'P0410';
  end if;

  update amux.team_workspace_config
     set oss_change_seq = oss_change_seq + 1
   where team_id = p_team_id
  returning oss_change_seq into v_seq;

  if not found then
    raise exception 'team_workspace_config row missing for team %', p_team_id;
  end if;

  insert into amux.amuxc_files (team_id, path, updated_by)
    values (p_team_id, p_dest_path, p_actor_id)
  on conflict do nothing;

  select * into strict v_file
    from amux.amuxc_files
   where team_id = p_team_id
     and amuxc_files.path = p_dest_path
   for update;

  if v_file.deleted = false and v_file.current_version > 0 then
    raise exception 'destination path is occupied'
      using errcode = 'P0409',
            hint    = json_build_object('path', p_dest_path)::text;
  end if;

  v_new_ver := v_file.current_version + 1;

  insert into amux.amuxc_file_versions
    (file_id, version, parent_version, content_hash, size, deleted,
     created_by, message)
  values
    (v_file.id, v_new_ver, v_file.current_version, v_trash.content_hash,
     v_trash.size, false, p_actor_id, 'recycle-bin restore');

  update amux.amuxc_files
     set current_version = v_new_ver,
         content_hash    = v_trash.content_hash,
         size            = v_trash.size,
         deleted         = false,
         change_seq      = v_seq,
         updated_by      = p_actor_id,
         updated_at      = now()
   where id = v_file.id;

  update amux.amuxc_document_trash
     set restored_at = now(),
         restored_path = p_dest_path
   where id = v_trash.id;

  return query select p_dest_path, v_new_ver, v_seq;
end;
$$;
