-- Exercise the production direct-publisher fence with an empty route set.
create function pg_temp.publish_withdrawal(gateway uuid) returns boolean language plpgsql as $$
declare j amux.app_api_jobs; digest text:=repeat('d',64);
begin
  select * into j from amux.app_api_stage_one_publisher_direct_claim(gateway,60);
  if not found or not j.scoped_required then return false; end if;
  if amux.app_api_stage_one_publisher_snapshot(gateway,j.id,j.generation,j.lease_token) is null then return false; end if;
  if not amux.app_api_stage_one_publisher_prepare(gateway,j.id,j.generation,j.lease_token,digest) then return false; end if;
  return amux.app_api_finish_scoped_projection(gateway,j.generation,j.id,j.lease_token,digest,'[]','[]');
end $$;
