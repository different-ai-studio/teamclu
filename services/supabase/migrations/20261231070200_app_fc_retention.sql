-- Same owner as M1/M2. A version hold is precise even when several
-- publications share one Release. B2 deployment/OSS history is independent.
do $$
begin
  if exists(select from unnest(array['amux.apps','amux.app_environment_cutovers','amux.app_environment_migrations',
    'amux.app_release_references','amux.app_lifecycle_operations','amux.app_secret_mode','amux.app_api_enrollments']) t
    where not has_table_privilege(current_user,t,'select') or row_security_active(t::regclass))
    or not has_table_privilege(current_user,'amux.app_release_references','trigger')
    or not has_table_privilege(current_user,'amux.app_environment_operations','trigger')
    or exists(select from unnest(array['state','lease_until','finished_at']) c
      where not has_column_privilege(current_user,'amux.app_environment_operations',c,'update'))
    or not has_any_column_privilege(current_user,'amux.app_environment_cutovers','update')
    or not has_function_privilege(current_user,'amux.lock_environment_snapshots(uuid[],uuid[])','execute')
    or not has_function_privilege(current_user,'amux.environment_uninstall(text,jsonb)','execute')
    then raise exception 'fc_gc_precheck' using errcode='42501'; end if;
end $$;

create table amux.app_fc_references (
  publisher uuid not null references amux.app_environment_fc_versions(operation_id) on delete cascade,
  kind text not null check(kind in ('rollback','approval','other')),
  reference_id uuid not null, primary key(publisher,kind,reference_id)
);
create table amux.app_fc_scans (
  environment_id uuid primary key references amux.app_environments(id) on delete cascade,
  scanned_at timestamptz not null
);
alter table amux.app_fc_references enable row level security;
alter table amux.app_fc_scans enable row level security;
revoke all on amux.app_fc_references,amux.app_fc_scans from public,anon,authenticated,service_role;

-- Both pin writers and claims serialize on the same version row(s). Reject
-- old snapshots that could miss a newly committed pin after waiting.
create function amux.guard_fc_reference() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare pub uuid; rid uuid; item record;
begin
  if tg_table_name='app_fc_references' then pub:=new.publisher;
  else rid:=new.release_id; end if;
  for item in select v.status,v.environment_id from amux.app_environment_fc_versions v
    left join amux.app_environment_deployments d on d.id=v.deployment_id
    where v.operation_id=pub or (d.release_id=rid and v.status<>'deleted')
    order by v.operation_id for update of v
  loop
    if current_setting('transaction_isolation')<>'read committed' or item.status not in ('serving','retained')
      or exists(select from amux.app_environment_operations where environment_id=item.environment_id
        and kind='undeploy' and finished_at is null)
      then raise exception 'version_unavailable' using errcode='PT409'; end if;
  end loop;
  return new;
end $$;
create trigger guard_fc_reference before insert or update on amux.app_fc_references
  for each row execute function amux.guard_fc_reference();
create trigger guard_fc_release_reference before insert or update on amux.app_release_references
  for each row when (new.kind in ('approval','rollback')) execute function amux.guard_fc_reference();

create function amux.fc_inventory(eid uuid) returns jsonb
language sql stable set search_path=pg_catalog as $$
  with owned as (
    select v.*,o.state,o.generation,d.release_id,d.recoverable,
      exists(select from amux.app_fc_references where publisher=v.operation_id)
      or exists(select from amux.app_release_references where release_id=d.release_id and kind in ('approval','rollback')) held
    from amux.app_environment_fc_versions v join amux.app_environment_operations o on o.id=v.operation_id
    join amux.app_environment_fc_state s on s.environment_id=v.environment_id and s.mode='stable'
      and (s.account_id,s.region,s.function_id,s.function_name)=(v.account_id,v.region,v.function_id,v.function_name)
    left join amux.app_environment_deployments d on d.id=v.deployment_id and d.environment_id=eid
    where v.environment_id=eid and v.status<>'deleted' and o.finished_at is not null
  ), recent as (
    select operation_id from owned where switched_at is not null
    order by switched_at desc,generation desc limit 5
  )
  select jsonb_build_object('target',x.target,'generation',e.generation::text,'revision',e.binding_revision::text,
    'profile',a.infra_profile,'serving',live.version_id,'aliasOwner',x.operation_id,'aliasDigest',x.alias_marker_digest,
    'triggerId',tr.external_id,'versions',(select jsonb_object_agg(version_id,operation_id) from owned),
    'blocked',exists(select from owned where held or status='deleting'),
    'candidates',coalesce((select jsonb_agg(jsonb_build_object('versionId',version_id,'publisher',operation_id,
      'pending',status='deleting') order by (status='deleting') desc,switched_at nulls last,version_id)
      from owned where not held and not coalesce(recoverable,false) and deployment_id is distinct from e.current_deployment_id and (
        status='deleting' or (status='retained' and state='succeeded' and operation_id not in (select operation_id from recent))
        or (status='failed' and state='failed' and switched_at is null and failed_at<=statement_timestamp()-interval '24 hours'))),'[]'))
  from amux.app_environments e join amux.apps a on a.id=e.app_id
    join owned live on live.status='serving' and live.deployment_id=e.current_deployment_id and live.state='succeeded'
    join lateral (select * from amux.app_environment_fc_switches where environment_id=eid and phase='succeeded'
      order by generation desc limit 1) x on x.to_version=live.version_id and x.target_deployment_id=live.deployment_id
    join amux.app_environment_bindings tr on tr.environment_id=e.id and tr.purpose='trigger'
      and tr.is_exclusive and tr.external_id is not null and tr.evidence->>'version'='stable'
      and tr.evidence->>'stableVersionId'=live.version_id and tr.account_id=live.account_id and tr.region=live.region
      and tr.subpath='' and tr.generation<=e.generation and tr.resource_locator='trigger:'||tr.external_id
      and tr.external_id=x.entry->>'triggerId'
    where e.id=eid and e.lifecycle='active' and not e.frozen and not e.protected and e.recycle_batch_id is null
      and a.multi_environment_enabled_at is not null and a.recycle_batch_id is null and not a.copy_deployment_pending and a.custom_domain is null
      and x.target=jsonb_build_object('appId',a.id,'environmentId',e.id,'functionId',live.function_id,
        'functionName',live.function_name,'accountId',live.account_id,'region',live.region)
      and exists(select from amux.app_environment_migrations where app_id=a.id and phase='active')
      and exists(select from amux.app_secret_mode where singleton and enabled)
      and not coalesce((select frozen from amux.app_environment_cutovers where app_id=a.id order by generation desc limit 1),false)
      and not exists(select from amux.app_environment_drains where app_id=a.id)
      and not exists(select from amux.app_lifecycle_operations where app_id=a.id and status<>'succeeded')
      and not exists(select from amux.environment_gateway_dependencies where app_id=a.id)
      and not exists(select from amux.app_environment_gateways where app_id=a.id)
      and not exists(select from amux.app_api_enrollments where app_id=a.id)
      and not exists(select from amux.app_environment_fc_switches where environment_id=e.id and finished_at is null)
      and (select count(*) from owned)=(select count(*) from amux.app_environment_fc_versions where environment_id=e.id and status<>'deleted')
      and not exists(select from owned where status in ('publishing','candidate') or version_id is null)
      and (select count(distinct b.purpose) from amux.app_environment_bindings b where b.environment_id=e.id
        and b.account_id=live.account_id and b.region=live.region and b.is_exclusive and b.generation<=e.generation
        and b.subpath='' and b.infra_profile is not distinct from a.infra_profile and (
          (b.purpose='function' and b.external_id=live.function_id and b.resource_locator='function:'||live.function_id
            and b.evidence->>'functionName'=live.function_name and (b.manager='platform' or (b.manager='legacy' and b.generation=0)))
          or (b.purpose='function_address' and b.external_id=live.function_name and b.resource_locator='function_address:'||live.function_name)))=2
$$;

-- A nil actor is a platform maintenance receipt, never a user capability.
-- No lease expiry permits another DELETE. Recovery can only observe absence.
create function amux.fc_gc(p_action text,p_input jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
  t jsonb:=p_input->'target'; aid uuid:=(t->>'appId')::uuid; eid uuid:=(t->>'environmentId')::uuid;
  plan jsonb; item jsonb; vid text:=p_input->>'versionId'; ticket jsonb;
  op uuid:=gen_random_uuid(); stamp timestamptz:=clock_timestamp(); actor constant uuid:='00000000-0000-0000-0000-000000000000';
begin
  -- Even a crashed worker must not hold the entire environment until the
  -- next daily scan. Only the service's own expired receipts are reaped.
  if p_action='schedule' then
    update amux.app_environment_operations o set state='failed',finished_at=stamp,lease_until=null
      where kind='gc' and actor_id=actor and finished_at is null and lease_until<=stamp
        and (p_input->'pairs') ? (o.app_id::text||'/'||o.environment_id::text);
  end if;
  if p_action in ('list','schedule') then
    return (select coalesce(jsonb_agg(q.plan),'[]') from (
      select amux.fc_inventory(s.environment_id) plan from amux.app_environment_fc_state s
      left join amux.app_fc_scans h on h.environment_id=s.environment_id
      where (p_input->'pairs') ? (s.app_id::text||'/'||s.environment_id::text)
        and (h.scanned_at is null or h.scanned_at<=stamp-interval '24 hours')
        and not exists(select from amux.app_environment_operations o where o.environment_id=s.environment_id
          and o.finished_at is null)
        and amux.fc_inventory(s.environment_id) is not null
      order by h.scanned_at nulls first,s.environment_id limit 8) q);
  end if;
  if current_setting('transaction_isolation')<>'read committed' then raise exception 'gc_conflict' using errcode='PT409'; end if;
  perform amux.lock_environment_snapshots(array[aid],array[eid]);
  if p_action in ('absent','unknown') then
    update amux.app_environment_operations set finished_at=stamp,lease_until=null,
      state=case when p_action='absent' then 'succeeded' else 'failed' end
      where id=(p_input->>'operationId')::uuid and environment_id=eid and actor_id=actor and kind='gc'
        and snapshot=p_input and finished_at is null and lease_until>clock_timestamp();
    if not found then raise exception 'gc_conflict' using errcode='PT409'; end if;
    if p_action='absent' then
      update amux.app_environment_fc_versions set status='deleted',deleted_at=stamp
        where operation_id=(p_input->>'publisher')::uuid and environment_id=eid and version_id=vid and status='deleting';
      if not found then raise exception 'gc_conflict' using errcode='PT409'; end if;
    end if;
    return 'true';
  end if;
  perform from amux.app_environment_cutovers where app_id=aid order by generation desc limit 1 for share;
  perform from amux.app_environment_fc_versions where environment_id=eid order by operation_id for update;
  plan:=amux.fc_inventory(eid);
  if plan is null or plan->'target' is distinct from t or plan->'generation' is distinct from p_input->'generation'
    or plan->'revision' is distinct from p_input->'revision'
    or exists(select from amux.app_environment_operations where environment_id=eid and finished_at is null)
    then raise exception 'gc_conflict' using errcode='PT409'; end if;
  insert into amux.app_fc_scans values(eid,stamp) on conflict(environment_id) do update set scanned_at=excluded.scanned_at
    where amux.app_fc_scans.scanned_at<=stamp-interval '24 hours';
  if not found then raise exception 'gc_conflict' using errcode='PT409'; end if;
  if p_action='skip' then return 'true'; end if;
  select c into item from jsonb_array_elements(plan->'candidates') c where c->>'versionId'=vid;
  if not found or p_action is distinct from 'claim' or plan is distinct from p_input-'versionId'
    then raise exception 'gc_conflict' using errcode='PT409'; end if;
  update amux.app_environment_fc_versions set status='deleting' where operation_id=(item->>'publisher')::uuid;
  update amux.app_environments set generation=generation+1 where id=eid;
  ticket:=item||jsonb_build_object('target',t,'operationId',op,'generation',((plan->>'generation')::bigint+1)::text,
    'revision',plan->>'revision','service','fc_gc');
  insert into amux.app_environment_operations(id,app_id,environment_id,generation,kind,actor_id,binding_revision,
    request_key,begin_hash,state,snapshot,lease_until)
    values(op,aid,eid,(ticket->>'generation')::bigint,'gc',actor,(plan->>'revision')::bigint,
      'gc-'||op,encode(sha256(convert_to(ticket::text,'UTF8')),'hex'),'pending',ticket,clock_timestamp()+interval '2 minutes');
  return ticket;
end $$;
revoke all on function amux.guard_fc_reference(),amux.fc_inventory(uuid),amux.fc_gc(text,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function amux.fc_gc(text,jsonb) to service_role;

-- B1 owns the uninstall queue, lease, ordered checkpoints and retirement.
-- Permit only this transaction's version-aware begin and worker. Old images
-- can list jobs but cannot acquire the lease or use the bulk child remover.
create or replace function amux.guard_fc_legacy_writer() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare required_action text;
begin
  if new.kind='undeploy' then
    if exists(select from amux.app_environment_fc_state where environment_id=new.environment_id) then
      if not exists(select from amux.fc_write_permits where environment_id=new.environment_id
        and attempt_id=new.environment_id and action='uninstall' and xid=pg_current_xact_id())
        then raise exception 'versioned_entry_required' using errcode='PT409'; end if;
      if new.state='succeeded' then
        update amux.app_environment_fc_versions set status='deleted',deleted_at=clock_timestamp()
          where environment_id=new.environment_id and status<>'deleted';
        delete from amux.app_environment_fc_state where environment_id=new.environment_id;
      end if;
    end if;
    return new;
  end if;
  if tg_op='INSERT' then
    required_action:='begin';
  elsif old.snapshot ? 'fcRelease' then
    new.snapshot:=new.snapshot||'{"fcRelease":true}';
    if new.state=old.state then return new; end if;
    if new.state='deploying' then
      required_action:='claim';
      new.snapshot:=new.snapshot||jsonb_build_object('fcRequestHash',new.request_hash);
    elsif old.state='deploying' then required_action:='finish';
    else return new; end if;
  else return new; end if;
  delete from amux.fc_write_permits p where p.attempt_id=new.attempt_id and p.environment_id=new.environment_id
    and p.xid=pg_current_xact_id() and p.action=required_action;
  if found then
    new.snapshot:=new.snapshot||'{"fcRelease":true}';
  elsif tg_op<>'INSERT' or exists(select from amux.app_environment_fc_versions where environment_id=new.environment_id)
    or exists(select from amux.app_environment_fc_state where environment_id=new.environment_id) then
    raise exception 'versioned_entry_required' using errcode='PT409';
  end if;
  return new;
end $$;
create trigger guard_fc_uninstall before update on amux.app_environment_operations
  for each row when (old.kind='undeploy') execute function amux.guard_fc_legacy_writer();

create function amux.begin_fc_uninstall(p_user uuid,p_app uuid,p_environment uuid,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare inventory jsonb; f jsonb;
begin
  perform amux.environment_operation(p_user,p_app,p_environment,'read','{}');
  perform from amux.app_environment_fc_versions where environment_id=p_environment order by operation_id for update;
  inventory:=amux.fc_inventory(p_environment);
  if inventory->>'blocked' is distinct from 'false' or p_input->>'kind' is distinct from 'undeploy'
    then raise exception 'version_unavailable' using errcode='PT409'; end if;
  insert into amux.fc_write_permits(attempt_id,environment_id,action) values(p_environment,p_environment,'uninstall');
  f:=amux.environment_operation(p_user,p_app,p_environment,'begin',p_input);
  delete from amux.fc_write_permits where attempt_id=p_environment;
  return f;
end $$;

create function amux.fc_uninstall(p_action text,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare eid uuid:=(p_input->>'environmentId')::uuid; inventory jsonb; job jsonb;
begin
  if p_action is null or p_action not in ('claim','start','complete','yield','unknown','failed','finish')
    then raise exception 'version_unavailable' using errcode='PT409'; end if;
  perform amux.lock_environment_snapshots(array[(p_input->>'appId')::uuid],array[eid]);
  inventory:=amux.fc_inventory(eid);
  if inventory->>'blocked' is distinct from 'false' then raise exception 'version_unavailable' using errcode='PT409'; end if;
  insert into amux.fc_write_permits(attempt_id,environment_id,action) values(eid,eid,'uninstall');
  job:=amux.environment_uninstall(p_action,p_input);
  delete from amux.fc_write_permits where attempt_id=eid;
  if p_action='claim' then return job||jsonb_build_object('inventory',inventory); end if;
  return job;
end $$;

-- The existing purge deletes operation history before deployments. Clear
-- only the offline, already removed FC records, never live resources.
create function amux.fc_purge_history() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from amux.app_environments where id=old.environment_id and lifecycle='purging')
    and not exists(select from amux.app_environment_fc_state where environment_id=old.environment_id)
    and not exists(select from amux.app_environment_fc_versions where environment_id=old.environment_id and status<>'deleted')
    then
    delete from amux.app_environment_fc_switches where operation_id=old.id;
    delete from amux.app_environment_fc_versions where operation_id=old.id;
  end if;
  return old;
end $$;
create trigger fc_purge_history before delete on amux.app_environment_operations
  for each row execute function amux.fc_purge_history();
revoke all on function amux.fc_purge_history(),amux.begin_fc_uninstall(uuid,uuid,uuid,jsonb),amux.fc_uninstall(text,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function amux.begin_fc_uninstall(uuid,uuid,uuid,jsonb),amux.fc_uninstall(text,jsonb) to service_role;
