-- Install with the M3 owner. The service calls this ONLY when its final
-- pre-dispatch check refused to return the write permit. A recovered
-- pending claim has no such proof and remains observation-only.
create function amux.fc_gc_cancel(p_ticket jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare eid uuid:=(p_ticket#>>'{target,environmentId}')::uuid;
begin
  perform amux.lock_environment_snapshots(array[(p_ticket#>>'{target,appId}')::uuid],array[eid]);
  update amux.app_environment_operations set state='cancelled',finished_at=clock_timestamp(),lease_until=null
    where id=(p_ticket->>'operationId')::uuid and environment_id=eid and kind='gc'
      and actor_id='00000000-0000-0000-0000-000000000000' and state='pending' and finished_at is null
      and snapshot=p_ticket and snapshot->'pending'='false'::jsonb and lease_until>clock_timestamp();
  if not found then raise exception 'gc_conflict' using errcode='PT409'; end if;
  -- The only two initial claim sources have disjoint switch evidence.
  update amux.app_environment_fc_versions set status=case when switched_at is null then 'failed' else 'retained' end
    where operation_id=(p_ticket->>'publisher')::uuid and environment_id=eid
      and version_id=p_ticket->>'versionId' and status='deleting'
      and (switched_at is not null or failed_at is not null);
  if not found then raise exception 'gc_conflict' using errcode='PT409'; end if;
  return 'true';
end $$;
revoke all on function amux.fc_gc_cancel(jsonb) from public,anon,authenticated;
grant execute on function amux.fc_gc_cancel(jsonb) to service_role;

-- B1 validates owner, generation, ordered step and unchanged resources.
-- Checkpoint one confirmed deletion and yield in the same transaction,
-- leaving the step open until a fresh inventory confirms an empty function.
create or replace function amux.fc_uninstall(p_action text,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  eid uuid:=(p_input->>'environmentId')::uuid; op uuid:=(p_input->>'operationId')::uuid;
  inventory jsonb; job jsonb; remaining jsonb; vid text:=p_input->>'versionId';
begin
  if p_action is null or p_action not in ('claim','start','complete','yield','unknown','failed','finish','page')
    then raise exception 'version_unavailable' using errcode='PT409'; end if;
  perform amux.lock_environment_snapshots(array[(p_input->>'appId')::uuid],array[eid]);
  inventory:=amux.fc_inventory(eid);
  if inventory->>'blocked' is distinct from 'false' then raise exception 'version_unavailable' using errcode='PT409'; end if;
  select (inventory->'versions')-coalesce(array(select jsonb_array_elements_text(o.snapshot->'fcRemoved')),'{}')
    into remaining from amux.app_environment_operations o where o.id=op and o.environment_id=eid and o.kind='undeploy'
      and o.finished_at is null for update;
  if not found then raise exception 'stale_environment_operation' using errcode='55000'; end if;
  insert into amux.fc_write_permits(attempt_id,environment_id,action) values(eid,eid,'uninstall');
  if p_action='page' then
    if p_input->>'step' is distinct from 'versions' then raise exception 'version_unavailable' using errcode='PT409'; end if;
    perform amux.environment_uninstall('complete',p_input);
    if (remaining ? vid) is not true then raise exception 'version_unavailable' using errcode='PT409'; end if;
    update amux.app_environment_operations set snapshot=jsonb_set(snapshot #- '{steps,versions}',
      '{fcRemoved}',coalesce(snapshot->'fcRemoved','[]')||jsonb_build_array(vid)) where id=op;
    job:=amux.environment_uninstall('yield',p_input);
  else
    if p_action='complete' and p_input->>'step'='versions' and remaining<>'{}'::jsonb
      then raise exception 'version_unavailable' using errcode='PT409'; end if;
    job:=amux.environment_uninstall(p_action,p_input);
  end if;
  delete from amux.fc_write_permits where attempt_id=eid;
  if p_action='claim' then return job||jsonb_build_object('inventory',jsonb_set(inventory,'{versions}',remaining)); end if;
  return job;
end $$;
