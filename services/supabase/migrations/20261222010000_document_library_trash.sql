-- 资料库 recycle bin. A documents/ tombstone keeps the last live hash so the
-- file can be restored; knowledge/ deletes stay irreversible tombstones.
-- Recycled bytes still count toward the team quota until purge or expiry.

create table if not exists amux.amuxc_document_trash (
  id             uuid        primary key default gen_random_uuid(),
  team_id        uuid        not null references amux.teams(id) on delete cascade,
  file_id        uuid        not null references amux.amuxc_files(id) on delete cascade,
  original_path  text        not null,
  content_hash   text        not null,
  size           bigint      not null default 0 check (size >= 0),
  deleted_by     uuid        not null references amux.actors(id) on delete restrict,
  deleted_at     timestamptz not null default now(),
  expires_at     timestamptz not null,
  restored_at    timestamptz,
  restored_path  text,
  purged_at      timestamptz
);

create unique index if not exists uniq_amuxc_document_trash_active_path
  on amux.amuxc_document_trash (team_id, original_path)
  where restored_at is null and purged_at is null;

create index if not exists idx_amuxc_document_trash_team_active
  on amux.amuxc_document_trash (team_id, deleted_at desc)
  where restored_at is null and purged_at is null;

comment on table amux.amuxc_document_trash is
  '资料库 recycle bin. One active row per deleted documents/ path. Restore revives the blob; purge leaves the tombstone and drops the recovery record.';

revoke all on table amux.amuxc_document_trash from public, anon, authenticated;
grant select, insert, update, delete on table amux.amuxc_document_trash to service_role;

-- Retention: 30 days. Skills trash is 7 days; documents are the team's files.
create or replace function amux.amuxc_document_trash_ttl()
returns interval
language sql
immutable
as $$ select interval '30 days' $$;

create or replace function amux.amuxc_complete_delete(
  p_team_id uuid,
  p_path text,
  p_parent_version integer,
  p_actor_id uuid,
  p_node_id text default null
) returns table(version integer, change_seq bigint)
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_file    amux.amuxc_files%rowtype;
  v_seq     bigint;
  v_new_ver int;
  v_hash    text;
  v_size    bigint;
begin
  update amux.team_workspace_config
     set oss_change_seq = oss_change_seq + 1
   where team_id = p_team_id
  returning oss_change_seq into v_seq;

  if not found then
    raise exception 'team_workspace_config row missing for team %', p_team_id;
  end if;

  select * into v_file
    from amux.amuxc_files
   where team_id = p_team_id
     and path    = p_path
   for update;

  if not found then
    raise exception 'file not found: %', p_path using errcode = 'P0404';
  end if;

  if v_file.current_version <> p_parent_version then
    raise exception 'cas-mismatch'
      using errcode = 'P0409',
            hint    = json_build_object(
                        'remote_version', v_file.current_version,
                        'remote_hash',    v_file.content_hash
                      )::text;
  end if;

  v_new_ver := v_file.current_version + 1;
  v_hash := v_file.content_hash;
  v_size := v_file.size;

  insert into amux.amuxc_file_versions
    (file_id, version, parent_version, content_hash, size, deleted,
     created_by, created_by_node_id)
  values
    (v_file.id, v_new_ver, p_parent_version, null, 0, true, p_actor_id, p_node_id);

  update amux.amuxc_files
     set current_version = v_new_ver,
         content_hash    = null,
         size            = 0,
         deleted         = true,
         change_seq      = v_seq,
         updated_by      = p_actor_id,
         updated_at      = now()
   where id = v_file.id;

  -- Keep a recovery record for 资料库 files. A missing hash means the row was
  -- already a tombstone; there is nothing to restore.
  if p_path like 'documents/%' and v_hash is not null then
    update amux.amuxc_document_trash
       set purged_at = now()
     where team_id = p_team_id
       and original_path = p_path
       and restored_at is null
       and purged_at is null;

    insert into amux.amuxc_document_trash
      (team_id, file_id, original_path, content_hash, size, deleted_by, expires_at)
    values
      (p_team_id, v_file.id, p_path, v_hash, coalesce(v_size, 0), p_actor_id,
       now() + amux.amuxc_document_trash_ttl());
  end if;

  return query select v_new_ver, v_seq;
end;
$$;

create or replace function amux.amuxc_complete_upload(p_session_id uuid, p_actor_id uuid)
returns table(version integer, content_hash text, change_seq bigint)
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_session   amux.amuxc_upload_sessions%rowtype;
  v_file      amux.amuxc_files%rowtype;
  v_seq       bigint;
  v_new_ver   int;
begin
  select * into v_session
    from amux.amuxc_upload_sessions
   where id = p_session_id
   for update;

  if not found then
    raise exception 'session not found' using errcode = 'P0404';
  end if;
  if v_session.actor_id <> p_actor_id then
    raise exception 'session does not belong to caller' using errcode = 'P0403';
  end if;
  if v_session.status <> 'pending' then
    raise exception 'session is %', v_session.status using errcode = 'P0410';
  end if;
  if v_session.expires_at < now() then
    raise exception 'session has expired' using errcode = 'P0410';
  end if;

  update amux.team_workspace_config
     set oss_change_seq = oss_change_seq + 1
   where team_id = v_session.team_id
  returning oss_change_seq into v_seq;

  if not found then
    raise exception 'team_workspace_config row missing for team %', v_session.team_id;
  end if;

  insert into amux.amuxc_files (team_id, path, updated_by)
    values (v_session.team_id, v_session.path, p_actor_id)
  on conflict (team_id, path) do nothing;

  select * into v_file
    from amux.amuxc_files
   where team_id = v_session.team_id
     and path    = v_session.path
   for update;

  if v_file.current_version <> v_session.parent_version then
    raise exception 'cas-mismatch'
      using errcode = 'P0409',
            hint    = json_build_object(
                        'remote_version', v_file.current_version,
                        'remote_hash',    v_file.content_hash
                      )::text;
  end if;

  v_new_ver := v_file.current_version + 1;

  update amux.amuxc_blobs b
     set verified = true
   where b.team_id      = v_session.team_id
     and b.content_hash = v_session.content_hash;

  insert into amux.amuxc_file_versions
    (file_id, version, parent_version, content_hash, size, deleted,
     created_by, created_by_node_id)
  values
    (v_file.id, v_new_ver, v_session.parent_version, v_session.content_hash,
     v_session.size, false, p_actor_id, v_session.node_id);

  update amux.amuxc_files
     set current_version = v_new_ver,
         content_hash    = v_session.content_hash,
         size            = v_session.size,
         deleted         = false,
         change_seq      = v_seq,
         updated_by      = p_actor_id,
         updated_at      = now()
   where id = v_file.id;

  update amux.amuxc_upload_sessions
     set status = 'completed'
   where id = p_session_id;

  -- A new live file at this path supersedes the recycle-bin copy.
  if v_session.path like 'documents/%' then
    update amux.amuxc_document_trash
       set restored_at = now(),
           restored_path = v_session.path
     where team_id = v_session.team_id
       and original_path = v_session.path
       and restored_at is null
       and purged_at is null;
  end if;

  return query select v_new_ver, v_session.content_hash, v_seq;
end;
$$;

create or replace function amux.amuxc_restore_document_trash(
  p_team_id uuid,
  p_trash_id uuid,
  p_actor_id uuid,
  p_dest_path text
) returns table(path text, version integer, change_seq bigint)
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_trash   amux.amuxc_document_trash%rowtype;
  v_file    amux.amuxc_files%rowtype;
  v_seq     bigint;
  v_new_ver int;
begin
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
  on conflict (team_id, path) do nothing;

  select * into v_file
    from amux.amuxc_files
   where team_id = p_team_id
     and path    = p_dest_path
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

create or replace function amux.amuxc_purge_expired_document_trash(p_team_id uuid)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_count integer;
begin
  update amux.amuxc_document_trash
     set purged_at = now()
   where team_id = p_team_id
     and restored_at is null
     and purged_at is null
     and expires_at <= now();
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- Recycled 资料库 bytes still occupy quota until they are purged.
create or replace function amux.amuxc_team_live_bytes(p_team_id uuid)
returns bigint
language sql
stable
security definer
set search_path = amux, public
as $$
  select coalesce((
           select sum(size) from amux.amuxc_files
            where team_id = p_team_id and deleted = false
         ), 0)::bigint
       + coalesce((
           select sum(size) from amux.amuxc_document_trash
            where team_id = p_team_id
              and restored_at is null
              and purged_at is null
              and expires_at > now()
         ), 0)::bigint;
$$;

comment on function amux.amuxc_restore_document_trash(uuid, uuid, uuid, text) is
  'Revive a 资料库 recycle-bin item at p_dest_path. Raises P0409 if that path is live.';
comment on function amux.amuxc_team_live_bytes(uuid) is
  'Sum of live amuxc_files.size plus active 资料库 recycle-bin bytes.';

revoke all on function amux.amuxc_restore_document_trash(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function amux.amuxc_restore_document_trash(uuid, uuid, uuid, text) to service_role;
revoke all on function amux.amuxc_purge_expired_document_trash(uuid) from public, anon, authenticated;
grant execute on function amux.amuxc_purge_expired_document_trash(uuid) to service_role;
revoke all on function amux.amuxc_document_trash_ttl() from public, anon, authenticated;
grant execute on function amux.amuxc_document_trash_ttl() to service_role;
