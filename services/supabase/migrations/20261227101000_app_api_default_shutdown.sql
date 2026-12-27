-- The disabled controller must keep reconciling until its empty snapshot is
-- applied. Never clear an uncertain Admin write, even on emergency shutdown.
create function amux.app_api_default_shutdown(p_environment_id uuid)
returns boolean language plpgsql security definer set search_path=pg_catalog,amux as $$
declare
 target uuid;
 next_generation bigint;
begin
 -- Preserve the App -> environment lock order used by app_api_enqueue.
 select a.id into target from amux.apps a
 where exists (select from amux.app_api_stage_one_routes r
   where r.environment_id=p_environment_id and r.enabled and r.target_app_id=a.id)
 order by a.id limit 1 for update of a;
 perform 1 from amux.app_api_environments where id=p_environment_id for update;
 if not found then return false; end if;
 if not exists (select from amux.app_api_stage_one_routes
   where environment_id=p_environment_id and enabled) then return true; end if;
 -- A concurrent writer committed between our two snapshots. Retry on the
 -- next poll instead of acquiring an App lock while holding the environment.
 if target is null then return false; end if;
 select generation into next_generation
 from amux.app_api_enqueue(p_environment_id,target,gen_random_uuid()::text);
 with withdrawn as (
   update amux.app_api_stage_one_routes
   set enabled=false, version=version+1, desired_generation=next_generation,
       updated_at=clock_timestamp()
   where environment_id=p_environment_id and enabled returning id
 )
 delete from amux.app_api_stage_one_route_callers c using withdrawn w where c.route_id=w.id;
 return true;
end $$;
revoke all on function amux.app_api_default_shutdown(uuid) from public,anon,authenticated;
grant execute on function amux.app_api_default_shutdown(uuid) to service_role;
