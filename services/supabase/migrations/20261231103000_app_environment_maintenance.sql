-- Discovery is service-only. The cursor grants no authority: each worker
-- must still claim the exact operation, batch or version through its own RPC.
create function amux.environment_maintenance(p_action text,p_after uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
  stamp timestamptz:=statement_timestamp();
  first_id uuid:=coalesce(p_after,'00000000-0000-0000-0000-000000000000'::uuid);
  aid uuid;
  ids uuid[];
begin
  if p_action='uninstall' then
    -- One app per page. Keep the original activation reservation and
    -- SKIP LOCKED semantics, including the gateway withdrawal barrier.
    select o.app_id into aid from amux.app_environment_operations o
      where o.app_id>first_id and o.finished_at is null and not o.snapshot ? 'inFlight'
        and (o.kind='undeploy' or (o.kind='deploy' and o.snapshot ? 'activation'))
        and (o.lease_until is null or o.lease_until<=stamp)
        and (o.activation_retry_at is null or o.activation_retry_at<=stamp)
      order by o.app_id limit 1;
    if aid is null then return '[]'; end if;
    return amux.environment_uninstall('list',jsonb_build_object('apps',jsonb_build_array(aid)));
  elsif p_action='purge' then
    return (select coalesce(jsonb_agg(page.app_id order by page.app_id),'[]') from (
      select distinct r.app_id from amux.app_recycle_batches r
      join amux.apps a on a.id=r.app_id and a.multi_environment_enabled_at is not null
      left join amux.app_environment_purges q on q.batch_id=r.id
      where r.app_id>first_id and r.state in ('recycled','purging') and not r.git_freeze_pending
        and (r.state='purging' or r.purge_after<=stamp)
        and r.deleted_at<=stamp-interval '2 hours'
        and (q.lease_until is null or q.lease_until<=stamp)
        and (r.environment_id is not null or not exists(select from amux.app_environments
          where app_id=r.app_id and lifecycle<>'purged' and recycle_batch_id is distinct from r.id))
      order by r.app_id limit 2
    ) page);
  elsif p_action in ('list','schedule') then
    -- Seek on the FC state PK before computing inventory. A page containing
    -- only busy, recently scanned or ineligible rows must advance too.
    select array(select environment_id from amux.app_environment_fc_state
      where environment_id>first_id and mode='stable' order by environment_id limit 8) into ids;
    if p_action='schedule' then
      update amux.app_environment_operations set state='failed',finished_at=stamp,lease_until=null
        where environment_id=any(ids) and kind='gc' and actor_id='00000000-0000-0000-0000-000000000000'
          and finished_at is null and lease_until<=stamp;
    end if;
    return (select coalesce(jsonb_agg(jsonb_build_object('appId',s.app_id,'environmentId',s.environment_id,
      'plan',case when (h.scanned_at is null or h.scanned_at<=stamp-interval '24 hours')
        and not exists(select from amux.app_environment_operations o where o.environment_id=s.environment_id
          and o.finished_at is null) then amux.fc_inventory(s.environment_id) end)
      order by s.environment_id),'[]')
      from amux.app_environment_fc_state s left join amux.app_fc_scans h using(environment_id)
      where s.environment_id=any(ids) and s.mode='stable');
  end if;
  raise exception 'invalid_maintenance_queue' using errcode='PT400';
end $$;
revoke all on function amux.environment_maintenance(text,uuid) from public,anon,authenticated;
grant execute on function amux.environment_maintenance(text,uuid) to service_role;
