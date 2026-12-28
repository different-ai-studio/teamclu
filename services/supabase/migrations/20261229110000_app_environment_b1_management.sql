-- Keep unconfirmed Git work outside app_environments. Even a short-lived
-- second row would permanently switch A1 clients to explicit targeting.
create table amux.app_environment_registrations (
  app_id uuid not null references amux.apps(id) on delete cascade,
  request_key text not null,
  request jsonb not null,
  environment_id uuid not null unique default gen_random_uuid(),
  code text not null unique default amux.new_environment_code(),
  remote jsonb not null,
  pending_until timestamptz not null default clock_timestamp()+interval '60 seconds',
  claimed_at timestamptz,
  state text not null default 'pending' check(state in ('pending','sending','complete','failed','expired')),
  primary key(app_id,request_key)
);
alter table amux.app_environment_registrations enable row level security;
revoke all on amux.app_environment_registrations from public,anon,authenticated,service_role;

-- Legacy delete and repository writers must also observe pending Git work.
-- Lock in app order, with NOWAIT for writers that already hold a repo row.
create function amux.guard_environment_registration() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare aid uuid;
begin
  aid:=case when tg_op='INSERT' then new.app_id else old.app_id end;
  perform from amux.apps where id=aid for no key update nowait;
  if found and exists(select from amux.app_environment_registrations where app_id=aid
      and (state='sending' or (state='pending' and pending_until>clock_timestamp()))) then
    raise exception 'lifecycle_conflict' using errcode='55000';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;
revoke all on function amux.guard_environment_registration() from public,anon,authenticated,service_role;
create trigger registration_delete_guard before insert on amux.app_lifecycle_operations
  for each row when (new.kind='delete') execute function amux.guard_environment_registration();
create trigger registration_remote_guard before update of remote_url,auth_kind on amux.app_forge_repos
  for each row when ((old.remote_url,old.auth_kind) is distinct from (new.remote_url,new.auth_kind))
  execute function amux.guard_environment_registration();
create trigger registration_remote_delete_guard before delete on amux.app_forge_repos
  for each row execute function amux.guard_environment_registration();

create function amux.environment_record(e amux.app_environments)
returns jsonb language sql immutable set search_path=pg_catalog as $$
 select jsonb_build_object('appEnvironmentId',e.id,'code',e.code,'name',e.name,'branch',e.branch,
   'bindingRevision',e.binding_revision::text,'lifecycle',e.lifecycle)
$$;
revoke all on function amux.environment_record(amux.app_environments) from public,anon,authenticated,service_role;

-- Called only by the pilot-gated service. All writes serialize with app
-- deletion and snapshot mutations. Never hold a lock across a Git call.
create function amux.manage_app_environment(p_caller_user_id uuid,p_app_id uuid,p_operation text,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  a amux.apps;
  e amux.app_environments;
  r amux.app_environment_registrations;
  actor uuid;
  rights record;
  visible uuid[];
  remote jsonb;
  target uuid:=(p_input->>'appEnvironmentId')::uuid;
  req_key text:=p_input->>'idempotencyKey';
  display_name text:=p_input->>'name';
  new_branch text:=p_input->>'branch';
  d uuid:=(p_input->>'defaultEnvironmentId')::uuid;
  w uuid:=(p_input->>'defaultWorkEnvironmentId')::uuid;
begin
  select * into a from amux.apps where id=p_app_id for update;
  if not found then raise exception 'not_found' using errcode='PT404'; end if;
  perform from amux.app_environment_migrations where app_id=a.id and phase='active' for share;
  if not found then raise exception 'environment_inactive' using errcode='PT404'; end if;
  select x.id into actor from amux.actors x where x.user_id=p_caller_user_id and x.team_id=a.team_id
    and (exists(select from amux.members m where m.id=x.id and m.status='active' for share)
      or exists(select from amux.agents g where g.id=x.id and g.status='active' for share)) for share;
  select * into rights from amux.app_access_for_user(a.id,p_caller_user_id);
  if actor is null or not found then raise exception 'not_found' using errcode='PT404'; end if;
  select array(select id from amux.app_environments where app_id=a.id and lifecycle='active'
    and amux.effective_environment_role(actor,a.id,id)<>'none' order by id for share) into visible;
  if cardinality(visible)=0 or (d is not null and d<>all(visible)) or (w is not null and w<>all(visible))
    or (p_operation in ('patch','inspect') and (target is null or target<>all(visible))) then
    raise exception 'not_found' using errcode='PT404';
  end if;
  if p_operation<>'list' then
    if rights.level<>'admin' or rights.delegated or (not rights.is_creator and
      amux.environment_member_level(a.id,actor,p_caller_user_id) is distinct from 'admin') then
      raise exception 'forbidden' using errcode='PT403';
    end if;
    if not exists(select from amux.app_secret_mode where singleton and enabled for share)
      or (select frozen from amux.app_environment_cutovers where app_id=a.id order by generation desc limit 1 for share)
      or exists(select from amux.app_lifecycle_operations where app_id=a.id and kind='delete' and status<>'succeeded')
      or exists(select from amux.environment_gateway_dependencies where app_id=a.id)
      or exists(select from amux.app_environment_gateways where app_id=a.id)
      or a.copy_deployment_pending then
      raise exception 'environment_conflict' using errcode='PT409';
    end if;
  end if;
  if p_operation='defaults' then
    if d is null and w is null then raise exception 'invalid_defaults' using errcode='PT400'; end if;
    if exists(select from amux.app_environments where id in (d,w) and frozen) then
      raise exception 'frozen' using errcode='PT409';
    end if;
    update amux.apps set default_environment_id=coalesce(d,default_environment_id),
      default_work_environment_id=coalesce(w,default_work_environment_id) where id=a.id returning * into a;
  end if;
  if p_operation in ('list','defaults') then
    return jsonb_build_object('items',(select jsonb_agg(amux.environment_record(v) order by v.created_at,v.id)
      from amux.app_environments v where v.id=any(visible)),
      'defaultEnvironmentId',case when a.default_environment_id=any(visible) then a.default_environment_id end,
      'defaultWorkEnvironmentId',case when a.default_work_environment_id=any(visible) then a.default_work_environment_id end);
  end if;

  -- Keep the unique index inputs bounded before any external write.
  if octet_length(display_name)>255 or octet_length(req_key)>255 then
    raise exception 'invalid_request' using errcode='PT400';
  end if;
  -- Under the app lock only an unclaimed read may expire. Preserve its
  -- request fingerprint until a same-input retry obtains a fresh ticket.
  update amux.app_environment_registrations set state='expired'
    where app_id=a.id and state='pending' and pending_until<=clock_timestamp();

  select jsonb_build_object('remoteUrl',remote_url,'authKind',auth_kind) into remote
    from amux.app_forge_repos where app_id=a.id and btrim(remote_url)<>'' for share;
  if p_operation in ('inspect','patch') then
    select * into strict e from amux.app_environments where app_id=a.id and id=target for update;
    if amux.effective_environment_role(actor,a.id,e.id)<>'admin' then
      raise exception 'forbidden' using errcode='PT403';
    end if;
    if e.frozen or (new_branch is not null and (remote is null or exists(
        select from amux.app_lifecycle_operations where app_id=a.id and status<>'succeeded'
          and (environment_id=e.id or environment_id is null)))) then
      raise exception 'environment_busy' using errcode='PT409';
    end if;
    if p_operation='inspect' then
      return jsonb_build_object('remote',remote,'revision',e.binding_revision::text);
    end if;
    if new_branch is not null and (remote is distinct from p_input->'remote'
        or e.binding_revision::text is distinct from p_input->>'revision') then
      raise exception 'binding_changed' using errcode='PT409';
    end if;
    if exists(select from amux.app_environment_registrations where app_id=a.id
      and state in ('pending','sending') and request->>'name'=display_name) then
      raise exception 'name_reserved' using errcode='PT409';
    end if;
    update amux.app_environments set name=coalesce(display_name,name),branch=coalesce(new_branch,branch)
      where id=e.id returning * into e;
    return amux.environment_record(e);
  end if;

  if remote is null or exists(select from amux.app_lifecycle_operations where app_id=a.id
      and status<>'succeeded' and a.multi_environment_enabled_at is null) then
    raise exception 'environment_conflict' using errcode='PT409';
  end if;
  select * into r from amux.app_environment_registrations where app_id=a.id and request_key=req_key for update;
  if p_operation='reserve' then
    if r.state='expired' and r.request=p_input then
      delete from amux.app_environment_registrations where environment_id=r.environment_id;
      r:=null;
    end if;
    if r.environment_id is not null then
      -- Two bounded 10s forge calls. A retry may reconcile after that
      -- window, but can never obtain a second write claim.
      if r.state='sending' and r.claimed_at>clock_timestamp()-interval '30 seconds' then
        raise exception 'registration_in_progress' using errcode='PT409';
      end if;
      if r.request<>p_input or r.state='failed' then raise exception 'request_conflict' using errcode='PT409'; end if;
    else
      if nullif(btrim(display_name),'') is null or nullif(btrim(new_branch),'') is null or nullif(btrim(req_key),'') is null then
        raise exception 'invalid_request' using errcode='PT400';
      end if;
      if (select count(*) from amux.app_environments where app_id=a.id and lifecycle<>'purged')
        +(select count(*) from amux.app_environment_registrations where app_id=a.id and state in ('pending','sending'))>=3
        or exists(select from amux.app_environments where app_id=a.id and name=display_name)
        or exists(select from amux.app_environment_registrations where app_id=a.id and state in ('pending','sending')
          and request->>'name'=display_name) then
        raise exception 'registration_conflict' using errcode='PT409';
      end if;
      insert into amux.app_environment_registrations(app_id,request_key,request,remote)
        values(a.id,req_key,p_input,remote) returning * into r;
    end if;
  elsif r.environment_id is null or target is distinct from r.environment_id then
    raise exception 'unknown_registration' using errcode='PT409';
  end if;
  if r.state='complete' then
    if r.environment_id<>all(visible) then raise exception 'not_found' using errcode='PT404'; end if;
    return (select amux.environment_record(v) from amux.app_environments v where id=r.environment_id);
  end if;
  if r.remote<>remote or r.state in ('failed','expired') then raise exception 'registration_changed' using errcode='PT409'; end if;
  if p_operation='reserve' then
    return jsonb_build_object('appEnvironmentId',r.environment_id,'idempotencyKey',req_key,'remote',remote,'state',r.state);
  elsif p_operation='claim' and r.state='pending' and r.request ? 'createFromSha' then
    update amux.app_environment_registrations set state='sending',claimed_at=clock_timestamp() where environment_id=r.environment_id;
    return '{"claimed":true}';
  elsif p_operation='cancel' and r.state=p_input->>'state' then
    update amux.app_environment_registrations
      set state=case when state='pending' and p_input->>'retryable'='true' then 'expired' else 'failed' end
      where environment_id=r.environment_id;
    return '{"cancelled":true}';
  elsif p_operation='finish' and (not (r.request ? 'createFromSha') or r.state='sending') then
    -- A1 remember_additional_environment flips the sticky flag on insert.
    -- No deployment, binding, credential, grant, data or Cron is inherited.
    insert into amux.app_environments(id,app_id,code,name,branch)
      values(r.environment_id,a.id,r.code,r.request->>'name',r.request->>'branch') returning * into e;
    update amux.app_environment_registrations set state='complete' where environment_id=e.id;
    return amux.environment_record(e);
  end if;
  raise exception 'registration_conflict' using errcode='PT409';
exception when unique_violation then
  raise exception 'environment_conflict' using errcode='PT409';
end $$;
revoke all on function amux.manage_app_environment(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function amux.manage_app_environment(uuid,uuid,text,jsonb) to service_role;
