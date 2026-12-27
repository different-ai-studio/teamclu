-- Keep physical account/region even for hostnames, whose ownership is global.
create unique index app_environment_host_owner on amux.app_environment_bindings
  (resource_locator) where purpose in ('domain','endpoint');
alter table amux.app_environment_bindings add column evidence jsonb;

-- Receipt identities may be provider strings and may repeat across applications.
-- Keep the original value in source_ref. The scoped digest is only a local key.
create function amux.shadow_deployment_id(uuid,text) returns uuid
language sql immutable strict set search_path=pg_catalog as $$
  select left(encode(sha256(uuid_send($1)||convert_to($2,'UTF8')),'hex'),32)::uuid
$$;

create function amux.stage_app_environment(p_app_id uuid,p_revision text,p_plan jsonb)
returns uuid language plpgsql security definer set search_path=pg_catalog as $$
declare
  a amux.apps;
  m amux.app_environment_migrations;
  env uuid;
  inv jsonb;
  h jsonb := p_plan->'historical';
  prior text := h->>'id';
  serving text := p_plan->>'servingId';
  attempt text := p_plan->>'attemptId';
  outcome text := p_plan->>'attemptResult';
  recovery text := h->>'recovery';
  previous_id uuid := amux.shadow_deployment_id(p_app_id,prior);
  attempt_id uuid := amux.shadow_deployment_id(p_app_id,attempt);
  cfg jsonb;
  r jsonb;
  k text;
  bid uuid;
  registered uuid[] := '{}';
  cp jsonb;
begin
  if p_plan->>'disposition' is distinct from 'ready' then raise exception 'shadow_not_ready'; end if;
  select * into a from amux.apps where id=p_app_id for update;
  if not found then raise exception 'shadow_revision_changed'; end if;
  select * into m from amux.app_environment_migrations where app_id=p_app_id for update;
  env := m.initial_environment_id;
  if env is not null then
    perform from amux.app_environments where id=env and app_id=p_app_id for update;
    if not found then raise exception 'shadow_mapping_invalid'; end if;
    -- The initial mapping survives subsequent changes to both defaults.
    if m.phase='active' then
      if p_revision is null or amux.app_environment_source_revision(p_app_id) is distinct from p_revision then
        raise exception 'shadow_revision_changed';
      end if;
      return env;
    end if;
  end if;
  if a.multi_environment_enabled_at is not null or m.cutover_generation>0 or
     (a.default_environment_id is not null and a.default_environment_id is distinct from env) or
     (a.default_work_environment_id is not null and a.default_work_environment_id is distinct from env)
    then raise exception 'shadow_mapping_invalid'; end if;

  -- begin_app_lifecycle and Copy source admission take the app lock. Copy
  -- targets have no FK. Fail fast if their worker already holds the job lock.
  perform from amux.app_copy_jobs where p_app_id in (source_app_id,target_app_id) for share nowait;
  perform from amux.app_lifecycle_operations where app_id=p_app_id for share nowait;
  perform from amux.app_env_vars where app_id=p_app_id for share nowait;
  perform from amux.app_secrets where app_id=p_app_id for share nowait;
  perform from amux.app_forge_repos where app_id=p_app_id for share nowait;
  perform from amux.app_cron_jobs where app_id=p_app_id for share nowait;
  perform from amux.app_grants where app_id=p_app_id for share nowait;
  inv := amux.app_environment_inventory(p_app_id);
  if p_revision is null or inv->>'revision' is distinct from p_revision then
    raise exception 'shadow_revision_changed';
  end if;
  if inv->'operations' is distinct from '[]'::jsonb or exists (
    select from amux.app_lifecycle_operations where app_id=p_app_id and status='failed'
  ) then raise exception 'shadow_busy'; end if;

  if not coalesce(
    p_plan->>'group' in ('G1','G2','G3','G4','G5','G6','G7','first_failed','unversioned')
    and jsonb_typeof(p_plan->'resources')='array'
    and jsonb_typeof(p_plan->'warnings')='array'
    and jsonb_typeof(p_plan->'current')='object'
    and (h='null'::jsonb or (jsonb_typeof(h->'id')='string' and btrim(prior)<>'' and recovery in ('missing','verified','retained_instance')))
    and (serving is null or serving=prior)
    and (p_plan->'branch'='null'::jsonb or jsonb_typeof(p_plan->'branch')='string')
    and (attempt is null or jsonb_typeof(p_plan->'attemptId')='string')
    and (case when a.fc_status='live' then serving is not null
              when a.fc_status='deploy_error' then serving is not distinct from prior and outcome='failed'
              when a.fc_status='uninstalled' then serving is null
              when a.fc_status is null or a.fc_status='not_deployed' then prior is null and serving is null
              else false end)
    and ((attempt is null and outcome is null) or (btrim(attempt)<>'' and
      ((outcome='success' and attempt=prior) or (outcome='failed' and attempt is distinct from prior)))),false)
    or exists (select from jsonb_array_elements_text(p_plan->'warnings') w(value)
      where value is null or value not in ('branch_unverified','update_failed','initialization_incomplete',
      'missing_revision','not_rebuildable','replacement_blocked','missing_deployment_config','auth_changed','variables_changed'))
    then raise exception 'shadow_not_ready'; end if;

  -- Persist only references. Neither the source inventory nor a raw plan is a checkpoint.
  foreach cfg in array array[p_plan->'current',h->'config'] loop
    if cfg is null or cfg='null'::jsonb then continue; end if;
    if cfg - array['auth','variablesRevision','policyRevision','credentialRefs'] <> '{}'::jsonb or
       not coalesce(cfg->>'auth' in ('none','platform') and
       jsonb_typeof(cfg->'variablesRevision') in ('null','string'),false) or
       (cfg ? 'policyRevision' and jsonb_typeof(cfg->'policyRevision')<>'string') or
       exists (select from jsonb_array_elements(cfg->'credentialRefs') x where jsonb_typeof(x)<>'string')
      then raise exception 'shadow_not_ready'; end if;
  end loop;
  -- A newer draft hides the last variable change before deployment. In that
  -- case inventory can report only the deployment watermark. For the same
  -- receipt and watermark keep the original reference (including JSON null).
  -- Other historical fields still participate in the immutable config hash.
  if prior=m.checkpoint->>'historicalId' and a.env_updated_at>a.env_deployed_at
     and m.checkpoint->'deployedAt'=inv->'deployed'
     and p_plan#>'{current,variablesRevision}'=inv->'variables'
     and h#>'{config,variablesRevision}'=inv->'deployed'
     and m.checkpoint#>'{deployed,variablesRevision}' is not null then
    h := jsonb_set(h,'{config,variablesRevision}',m.checkpoint#>'{deployed,variablesRevision}');
  end if;
  cp := jsonb_build_object('stage','shadow','group',p_plan->>'group','warnings',p_plan->'warnings',
    'historicalId',prior,'deployedAt',inv->'deployed',
    'recovery',recovery,'current',p_plan->'current','deployed',h->'config','status',a.fc_status,
    'provision',a.provision_status,'servingId',serving,'attemptId',attempt);
  if env is null then
    env := amux.insert_app_environment(p_app_id,'default',p_plan->>'branch');
    update amux.apps set default_environment_id=env,default_work_environment_id=env where id=p_app_id;
  end if;

  for r in select value from jsonb_array_elements(p_plan->'resources') loop
    k := r->>'kind';
    if not coalesce(jsonb_typeof(r->'id')='string' and k in ('function','trigger','domain','endpoint','log','image','artifact','storage',
       'database','schema','role','cron','repository') and btrim(r->>'id')<>''
       and (k='cron' or (jsonb_typeof(r->'account')='string' and jsonb_typeof(r->'region')='string'
         and btrim(r->>'account')<>'' and btrim(r->>'region')<>''))
       and (not (r ? 'version') or jsonb_typeof(r->'version')='string')
       and (not (r ? 'prefix') or jsonb_typeof(r->'prefix')='string')
       and (k not in ('storage','artifact') or btrim(r->>'prefix')<>''),false) or
       exists(select from jsonb_array_elements(r->'permissions') x where jsonb_typeof(x)<>'string')
      then raise exception 'shadow_not_ready'; end if;
    insert into amux.app_environment_bindings(environment_id,purpose,account_id,region,resource_locator,
      subpath,is_exclusive,infra_profile,manager,external_id,evidence)
    values (env,k,case when k='cron' then 'platform' else r->>'account' end,coalesce(r->>'region',''),
      case when k in ('domain','endpoint') then 'dns:' when k in ('storage','artifact') then 'oss:'
           else k||':' end || (r->>'id'),
      case when k in ('domain','endpoint') then '' else coalesce(r->>'prefix','') end,
      k<>'image',a.infra_profile,'legacy',r->>'id',
      jsonb_strip_nulls(jsonb_build_object('version',r->>'version','login',(r->>'login')::boolean,
        'permissions',r->'permissions')))
    on conflict (environment_id,purpose,account_id,region,resource_locator,subpath) do update
      set evidence=excluded.evidence,infra_profile=excluded.infra_profile
      where app_environment_bindings.manager='legacy' and app_environment_bindings.generation=0
    returning id into bid;
    if bid is null or bid=any(registered) then raise exception 'shadow_binding_conflict'; end if;
    registered := array_append(registered,bid);
  end loop;
  delete from amux.app_environment_bindings where environment_id=env and manager='legacy'
    and generation=0 and not (id=any(registered));

  if prior is not null then
    insert into amux.app_environment_deployments(id,environment_id,source_ref,idempotency_key,
        git_sha,artifact_digest,config_ref,recoverable,status,verified_at)
      values (previous_id,env,prior,'shadow:'||prior,
        case when h#>>'{revision,kind}'='git' then h#>>'{revision,value}' end,
        case when h#>>'{revision,kind}'='sha256' then h#>>'{revision,value}' end,
        case when jsonb_typeof(h->'config')='object' then encode(sha256(convert_to((h->'config')::text,'UTF8')),'hex') end,
        recovery='verified','succeeded',now())
      on conflict (id) do update set recoverable=excluded.recoverable
        where app_environment_deployments.environment_id=env and app_environment_deployments.status='succeeded'
          and app_environment_deployments.idempotency_key=excluded.idempotency_key
          and app_environment_deployments.git_sha is not distinct from excluded.git_sha
          and app_environment_deployments.artifact_digest is not distinct from excluded.artifact_digest
          and app_environment_deployments.config_ref is not distinct from excluded.config_ref;
    if not found then raise exception 'shadow_deployment_conflict'; end if;
  end if;
  if outcome='failed' then
    insert into amux.app_environment_deployments(id,environment_id,source_ref,idempotency_key,status)
      values (attempt_id,env,attempt,'shadow:'||attempt,'failed') on conflict (id) do nothing;
    if not exists(select from amux.app_environment_deployments where id=attempt_id and environment_id=env
        and status='failed' and idempotency_key='shadow:'||attempt)
      then raise exception 'shadow_deployment_conflict'; end if;
  end if;
  update amux.app_environments set current_deployment_id=case when serving is not null then previous_id end,
    latest_attempt_id=attempt_id,desired_config_ref=encode(sha256(convert_to((p_plan->'current')::text,'UTF8')),'hex')
    where id=env and generation=0;
  if not found then raise exception 'shadow_mapping_invalid'; end if;
  insert into amux.app_environment_migrations(app_id,initial_environment_id,source_revision,phase,checkpoint)
    values(p_app_id,env,p_revision,'shadow',cp)
    on conflict(app_id) do update set source_revision=excluded.source_revision,phase='shadow',checkpoint=excluded.checkpoint;
  -- Catch related source changes during registration. Cutover must recheck
  -- again under the write fence, including changes after this transaction.
  if amux.app_environment_source_revision(p_app_id) is distinct from p_revision then
    raise exception 'shadow_revision_changed';
  end if;
  return env;
end
$$;
revoke all on function amux.stage_app_environment(uuid,text,jsonb),amux.shadow_deployment_id(uuid,text)
  from public,anon,authenticated;
grant execute on function amux.stage_app_environment(uuid,text,jsonb) to service_role;
