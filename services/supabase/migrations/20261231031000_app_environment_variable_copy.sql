-- Candidates and writes share the same eligibility check. The client never
-- receives variable contents or submits a replacement value on this path.
create function amux.copy_environment_variable(
  p_user uuid, p_app uuid, p_source uuid, p_target uuid, p_key text, p_version timestamptz
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  candidates jsonb := '[]';
  v amux.app_environment_variables;
  stamp timestamptz;
begin
  if (p_target is null and (p_key is not null or p_version is not null))
    or (p_target is not null and (p_source=p_target or p_key is null or p_version is null))
    then raise exception 'invalid_copy' using errcode='PT400'; end if;

  -- Serialize with B1 role, lifecycle and variable writers. Reuse its
  -- snapshot and access checks, including active, frozen and gateway fences.
  perform amux.lock_environment_snapshots(array[p_app,p_app],array[p_source,coalesce(p_target,p_source)]);
  perform amux.environment_operation(p_user,p_app,p_source,'list','{}');
  if p_target is not null then
    if not coalesce((amux.environment_operation(p_user,p_app,p_target,'list','{}')->>'canWrite')::boolean,false)
      then raise exception 'forbidden' using errcode='PT403'; end if;
    if exists(select from amux.app_environment_drains where app_id=p_app)
      or (select count(*) from amux.app_environment_variables where environment_id=p_target)>=100
      then raise exception 'copy_conflict' using errcode='PT409'; end if;
  end if;

  for v in select * from amux.app_environment_variables
    where app_id=p_app and environment_id=p_source and not is_secret and ciphertext is null and value is not null
      and (p_target is null or (key=p_key and updated_at=p_version))
      and key ~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$'
      and key !~* '^(TEAMCLU_|PORT$|NODE_ENV$|DATABASE_URL$|APP_PUBLIC_URL$|API_BASE$|SUPABASE_)'
      and key !~* 'secret|password|passwd|token|key|credential|private|cookie|signature|session|authorization|dsn|connection_string'
      and value !~* 'bearer[[:space:]]|basic[[:space:]]|-----BEGIN|://[^/[:space:]]*@|(password|token|secret|signature|key)[[:space:]]*[:=]|sk-|ghp_|AKIA|[a-z0-9_-]{32,}'
    order by key for share
  loop
    if p_target is null then
      candidates:=candidates||jsonb_build_object('key',v.key,'version',v.updated_at);
      continue;
    end if;
    stamp:=clock_timestamp();
    insert into amux.app_environment_variables(app_id,environment_id,key,is_secret,value,updated_by_user_id,updated_at)
      values(p_app,p_target,v.key,false,v.value,p_user,stamp)
      on conflict(environment_id,key) do nothing;
    if not found then raise exception 'copy_conflict' using errcode='PT409'; end if;
    update amux.app_environment_runtime set projection=projection||jsonb_build_object('env_updated_at',stamp)
      where environment_id=p_target;
    update amux.app_environments set desired_config_ref=gen_random_uuid()::text where id=p_target;
    return '{"copied":true}';
  end loop;
  if p_target is not null then raise exception 'copy_conflict' using errcode='PT409'; end if;
  return jsonb_build_object('items',candidates);
end $$;
revoke all on function amux.copy_environment_variable(uuid,uuid,uuid,uuid,text,timestamptz) from public,anon,authenticated;
grant execute on function amux.copy_environment_variable(uuid,uuid,uuid,uuid,text,timestamptz) to service_role;
