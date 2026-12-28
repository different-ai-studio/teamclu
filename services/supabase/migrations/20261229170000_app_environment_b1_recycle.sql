-- Only explicit B1 batches are cleanup candidates. Retain the receipt even
-- after physical removal. Null environment_id means a whole-app batch.
create table amux.app_recycle_batches (
  id uuid primary key default gen_random_uuid(),
  app_id uuid not null, environment_id uuid, deleted_by uuid not null,
  deleted_at timestamptz not null, purge_after timestamptz not null,
  state text not null check(state in ('recycled','restored','purging','purged')),
  prior jsonb not null, unique(app_id,id),
  check (purge_after=deleted_at+interval '720 hours')
);
create unique index live_recycle_batch on amux.app_recycle_batches(app_id,environment_id)
  nulls not distinct where state in ('recycled','purging');
create index due_recycle_batch on amux.app_recycle_batches(purge_after) where state='recycled';
alter table amux.apps add column recycle_batch_id uuid,
  add foreign key(id,recycle_batch_id) references amux.app_recycle_batches(app_id,id);
alter table amux.app_environments add column recycle_batch_id uuid,
  add foreign key(app_id,recycle_batch_id) references amux.app_recycle_batches(app_id,id);
create policy hide_recycled_app on amux.apps as restrictive for all to authenticated
  using(recycle_batch_id is null) with check(recycle_batch_id is null);
create policy hide_recycled_repository on amux.app_forge_repos as restrictive for select to authenticated
  using(exists(select from amux.apps a where a.id=app_id and a.recycle_batch_id is null));

-- Future promotion path and review writers must reserve the target in
-- their own transaction. Existing gateway references are checked separately.
create table amux.app_environment_references (
  app_id uuid not null, environment_id uuid not null,
  kind text not null check(kind in ('path','review')), reference_id uuid not null,
  primary key(environment_id,kind,reference_id),
  foreign key(app_id,environment_id) references amux.app_environments(app_id,id)
);
alter table amux.app_recycle_batches enable row level security;
alter table amux.app_environment_references enable row level security;
revoke all on amux.app_recycle_batches,amux.app_environment_references from public,anon,authenticated,service_role;
grant select on amux.app_recycle_batches,amux.app_environment_references to service_role;

create function amux.guard_recycled_target() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_table_name='app_forge_repos' then
    perform from amux.apps where id=coalesce(new.app_id,old.app_id) and recycle_batch_id is null for share nowait;
    if tg_op='DELETE' and not exists(select from amux.apps where id=old.app_id) then return old; end if;
  else
    perform from amux.app_environments where id=new.environment_id and lifecycle='active' for share nowait;
  end if;
  if not found then raise exception 'recycled_target' using errcode='PT409'; end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;
revoke all on function amux.guard_recycled_target() from public,anon,authenticated,service_role;
create trigger active_reference before insert or update on amux.app_environment_references
  for each row execute function amux.guard_recycled_target();
create trigger freeze_repository before insert or update or delete on amux.app_forge_repos
  for each row execute function amux.guard_recycled_target();

-- The revision is opaque to clients. A changed role, policy, binding,
-- generation or batch invalidates an early cleanup confirmation.
create function amux.recycle_revision(batch amux.app_recycle_batches) returns text
language sql stable set search_path=pg_catalog set timezone='UTC' as $$
  select encode(sha256(convert_to(jsonb_build_array(batch.id,batch.app_id,batch.environment_id,
    batch.purge_after,jsonb_agg(jsonb_build_array(e.id,e.binding_revision,e.generation,
      (select jsonb_agg(to_jsonb(b) order by b.id) from amux.app_environment_bindings b where b.environment_id=e.id))
      order by e.id))::text,'UTF8')),'hex')
    from amux.app_environments e where e.app_id=batch.app_id and e.recycle_batch_id=batch.id
$$;
revoke all on function amux.recycle_revision(amux.app_recycle_batches) from public,anon,authenticated,service_role;

create function amux.environment_recycle(p_user uuid,p_app uuid,p_environment uuid,p_action text,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  a amux.apps;
  e amux.app_environments;
  b amux.app_recycle_batches;
  actor uuid;
  rights record;
  role_name text;
  runtime jsonb;
  prior jsonb:='{}';
  whole boolean:=p_environment is null;
  existing uuid;
  revision text;
  stamp timestamptz;
  next_state text;
begin
  select * into a from amux.apps where id=p_app for update;
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  if a.multi_environment_enabled_at is null then
    if whole and p_action='delete' then return '{"legacy":true}'; end if;
    raise exception 'not_found' using errcode='PT404';
  end if;
  if p_action is null or p_action not in ('delete','restore','purge') or p_input ? 'legacySelector'
    then raise exception 'invalid_target' using errcode='PT400'; end if;
  perform from amux.app_environment_migrations where app_id=a.id and phase='active' for share;
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  select x.id into actor from amux.actors x where x.team_id=a.team_id and x.user_id=p_user
    and (exists(select from amux.members m where m.id=x.id and m.status='active' for share)
      or exists(select from amux.agents g where g.id=x.id and g.status='active' for share)) for share;
  select * into rights from amux.app_access_for_user(a.id,p_user);
  if actor is null or not found then raise exception 'not_found' using errcode='PT404'; end if;
  perform from amux.app_environments where app_id=a.id and (whole or id=p_environment)
    and lifecycle<>'purged' order by id for update;
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  -- Business roles intentionally resolve to none while recycled. A direct
  -- admin must still satisfy current overrides, even on an earlier batch.
  for e in select * from amux.app_environments where app_id=a.id and (whole or id=p_environment)
      and lifecycle<>'purged' order by id loop
    role_name:=coalesce((select level from amux.app_environment_permissions
      where app_id=a.id and app_environment_id=e.id and member_id=actor),
      case when rights.is_creator then 'admin' else amux.environment_member_level(a.id,actor,p_user) end,'none');
    if role_name='none' and not whole then raise exception 'not_found' using errcode='PT404'; end if;
    if rights.level<>'admin' or rights.delegated or role_name<>'admin' or
      (not rights.is_creator and amux.environment_member_level(a.id,actor,p_user) is distinct from 'admin') then
      raise exception 'forbidden' using errcode='PT403';
    end if;
    if e.frozen or e.protected or e.lifecycle not in ('active','recycled')
        or (e.lifecycle='active')<>(e.recycle_batch_id is null) then
      raise exception 'target_conflict' using errcode='PT409';
    end if;
  end loop;
  if whole then existing:=a.recycle_batch_id;
  else
    if a.recycle_batch_id is not null or exists(select from amux.app_environment_drains where app_id=a.id)
      then raise exception 'app_frozen' using errcode='PT409'; end if;
    existing:=e.recycle_batch_id;
  end if;
  if not exists(select from amux.app_secret_mode where singleton and enabled for share)
    or (select frozen from amux.app_environment_cutovers where app_id=a.id order by generation desc limit 1 for share)
    or exists(select from amux.environment_gateway_dependencies where app_id=a.id)
    or exists(select from amux.app_environment_gateways where app_id=a.id)
    or exists(select from amux.app_api_direct_routes where target_app_id=a.id)
    or exists(select from amux.app_api_requests where a.id in (caller_app_id,target_app_id) and status='pending')
    or exists(select from amux.app_api_confirmations where status='pending' and expires_at>clock_timestamp()
      and a.id::text in (app_id::text,preview->>'targetAppId',preview->>'callerAppId'))
    or exists(select from amux.app_actions where app_id=a.id and (whole or environment_id=p_environment)
      and amux.app_action_effective_status(status,created_at) in ('queued','delivered'))
    or exists(select from amux.app_environment_references where app_id=a.id and (whole or environment_id=p_environment))
    or exists(select from amux.app_lifecycle_operations where app_id=a.id and status<>'succeeded')
    or exists(select from amux.app_copy_jobs where a.id in (source_app_id,target_app_id) and status not in ('failed','succeeded'))
    or exists(select from amux.app_environment_operations where app_id=a.id and (whole or environment_id=p_environment) and finished_at is null)
    or exists(select from amux.app_environment_registrations where app_id=a.id
      and (state='sending' or (state='pending' and pending_until>clock_timestamp())))
    then raise exception 'lifecycle_conflict' using errcode='PT409'; end if;

  if existing is null then
    if p_action<>'delete' then raise exception 'no_batch' using errcode='PT409'; end if;
    if not whole and (p_environment in (a.default_environment_id,a.default_work_environment_id)
      or not exists(select from amux.app_environments where app_id=a.id and id<>p_environment and lifecycle='active' and not frozen))
      then raise exception 'default_or_last' using errcode='PT409'; end if;
    b.id:=gen_random_uuid();
    if whole and not amux.drain_environment_operations(a.id,b.id,false) then
      raise exception 'busy' using errcode='PT409';
    end if;
    for e in select * from amux.app_environments where app_id=a.id and lifecycle='active'
        and (whole or id=p_environment) order by id loop
      select projection into runtime from amux.app_environment_runtime where environment_id=e.id for update;
      if not found or e.current_deployment_id is not null or runtime->>'fc_endpoint' is not null
        or runtime->>'env_deployed_at' is not null
        or exists(select from amux.app_environment_bindings where environment_id=e.id and purpose in ('trigger','function','endpoint'))
        or exists(select from amux.app_environment_deployments where environment_id=e.id and status in ('pending','running'))
        or exists(select from amux.app_secrets where app_environment_id=e.id and revoked_at is null
          and kind in ('action_token','storage_token','database_password','cron_signing_key'))
        or exists(select from amux.app_cron_jobs where environment_id=e.id and (enabled or next_run_at is not null))
        then raise exception 'runtime_present' using errcode='PT409'; end if;
      if runtime->>'fc_status'='not_deployed' then
        if runtime->>'start_spec' is not null or runtime->>'fc_function_name' is not null or a.copy_deployment_pending
          or exists(select from amux.app_environment_deployments where environment_id=e.id and status='succeeded')
          or exists(select from amux.app_environment_bindings where environment_id=e.id and purpose in ('database','role','schema'))
          then raise exception 'unverified_residue' using errcode='PT409'; end if;
      elsif runtime->>'fc_status' is distinct from 'uninstalled'
        or runtime#>>'{undeploy_operation,status}' is distinct from 'succeeded' then
        raise exception 'uninstall_required' using errcode='PT409';
      end if;
      prior:=prior||jsonb_build_object(e.id::text,runtime->>'fc_status');
    end loop;
    if prior='{}' then raise exception 'no_active_target' using errcode='PT409'; end if;
    stamp:=clock_timestamp();
    insert into amux.app_recycle_batches(id,app_id,environment_id,deleted_by,deleted_at,purge_after,state,prior)
      values(b.id,a.id,p_environment,actor,stamp,stamp+interval '720 hours','recycled',prior) returning * into b;
    update amux.app_environments set lifecycle='recycled',recycle_batch_id=b.id,session_version=session_version+1
      where app_id=a.id and b.prior ? id::text;
    if whole then update amux.apps set recycle_batch_id=b.id where id=a.id; end if;
  else
    select * into b from amux.app_recycle_batches where id=existing and app_id=a.id
      and environment_id is not distinct from p_environment and state='recycled' for update;
    if not found or (whole and not exists(select from amux.app_environment_drains where app_id=a.id and operation_id=b.id))
      or b.prior is distinct from (select jsonb_object_agg(v.id::text,r.projection->>'fc_status')
        from amux.app_environments v join amux.app_environment_runtime r on r.environment_id=v.id
        where v.app_id=a.id and v.recycle_batch_id=b.id and v.lifecycle='recycled') then
      raise exception 'invalid_batch' using errcode='PT409';
    end if;
  end if;
  revision:=amux.recycle_revision(b);
  next_state:='recycled';
  if p_action<>'delete' then
    if b.purge_after<=clock_timestamp() then raise exception 'expired' using errcode='PT409'; end if;
    if p_action='purge' then
      if p_input->>'operationId' is distinct from b.id::text or p_input->>'revision' is distinct from revision
        then raise exception 'stale_confirmation' using errcode='PT409'; end if;
      next_state:='purging';
    else
      next_state:='active';
      if whole then
        update amux.apps set recycle_batch_id=null where id=a.id;
        perform amux.drain_environment_operations(a.id,b.id,true);
      end if;
    end if;
    update amux.app_recycle_batches set state=case when next_state='active' then 'restored' else next_state end where id=b.id;
    update amux.app_environments set lifecycle=next_state,recycle_batch_id=case when next_state='purging' then b.id end
      where app_id=a.id and recycle_batch_id=b.id;
  end if;
  return jsonb_build_object('lifecycle',next_state,'operationId',b.id,'revision',revision,
    'deletedAt',case when next_state<>'active' then b.deleted_at end,
    'purgeAfter',case when next_state<>'active' then b.purge_after end);
end $$;
revoke all on function amux.environment_recycle(uuid,uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function amux.environment_recycle(uuid,uuid,uuid,text,jsonb) to service_role;

-- A recycled initial mapping must not block changing only the batch pointer.
-- All deletes and every deployment or configuration write retain A1's guard.
drop trigger zz_environment_projection on amux.apps;
create trigger zz_environment_projection_delete before delete on amux.apps
  for each row execute function amux.guard_environment_projection();
create trigger zz_environment_projection before update on amux.apps for each row
  when (old.recycle_batch_id is not distinct from new.recycle_batch_id or
    (to_jsonb(old)-'recycle_batch_id'-'updated_at') is distinct from (to_jsonb(new)-'recycle_batch_id'-'updated_at'))
  execute function amux.guard_environment_projection();
