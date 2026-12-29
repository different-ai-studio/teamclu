-- Repository replacement, including an A -> B -> A change, invalidates the
-- same snapshots as branch and permission changes. Leave credential-only
-- timestamp refreshes alone.
create trigger binding_repository after insert or delete on amux.app_forge_repos
  for each row execute function amux.environment_access_revision();
create trigger binding_repository_update after update of app_id,remote_url,auth_kind on amux.app_forge_repos
  for each row when ((old.app_id,old.remote_url,old.auth_kind) is distinct from
                     (new.app_id,new.remote_url,new.auth_kind))
  execute function amux.environment_access_revision();

-- Internal only. The B1 list gate checks active actor, application-level
-- access (independent of environment grants), and visible active targets.
-- Never send the remote or the authentication kind to a client.
create function amux.read_app_environment_source(
  p_caller_user_id uuid,p_app_id uuid,p_app_environment_id uuid
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare visible jsonb; choice jsonb; remote jsonb;
begin
  visible:=amux.manage_app_environment(p_caller_user_id,p_app_id,'list','{}');
  if p_app_environment_id is not null then
    select item into choice from jsonb_array_elements(visible->'items') item
      where item->>'appEnvironmentId'=p_app_environment_id::text;
    if not found then raise exception 'not_found' using errcode='PT404'; end if;
    if choice->>'branch' is null or exists(select from amux.app_environments
      where id=p_app_environment_id and frozen) then
      raise exception 'source_unavailable' using errcode='PT409';
    end if;
  end if;
  select jsonb_build_object('remoteUrl',remote_url,'authKind',auth_kind) into remote
    from amux.app_forge_repos where app_id=p_app_id and btrim(remote_url)<>'' for share;
  if not found then raise exception 'remote_required' using errcode='PT409'; end if;
  return jsonb_build_object('appId',p_app_id,'appEnvironmentId',p_app_environment_id,
    'branch',choice->>'branch','bindingRevision',choice->>'bindingRevision','remote',remote);
end $$;
revoke all on function amux.read_app_environment_source(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function amux.read_app_environment_source(uuid,uuid,uuid) to service_role;

-- A separate entry point prevents a B2 server against a B1 database from
-- silently dropping the client precondition. B1 callers can drain unchanged.
-- B1 inspect locks the app, environment and remote until this RPC returns.
-- Patch repeats that gate in its own transaction after the Git round trip.
create function amux.manage_app_environment_branch(
  p_caller_user_id uuid,p_app_id uuid,p_operation text,p_input jsonb
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare evidence jsonb;
begin
  if p_operation not in ('inspect','patch') or nullif(btrim(p_input->>'branch'),'') is null
    or jsonb_typeof(p_input->'expectedBindingRevision') is distinct from 'string'
    or p_input->>'expectedBindingRevision' !~ '^(0|[1-9][0-9]{0,18})$' then
    raise exception 'invalid_request' using errcode='PT400';
  end if;
  evidence:=amux.manage_app_environment(p_caller_user_id,p_app_id,'inspect',p_input);
  if evidence->>'revision' is distinct from p_input->>'expectedBindingRevision' then
    raise exception 'binding_changed' using errcode='PT409';
  end if;
  if p_operation='inspect' then return evidence; end if;
  return amux.manage_app_environment(p_caller_user_id,p_app_id,'patch',p_input);
end $$;
revoke all on function amux.manage_app_environment_branch(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function amux.manage_app_environment_branch(uuid,uuid,text,jsonb) to service_role;
