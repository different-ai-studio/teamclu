-- Only the platform scheduler holds the random proof. The app already knows
-- its own signing key, so a valid app signature alone cannot grant entry.
alter table amux.environment_cron_claims add column entry_digest text;

create function amux.issue_cron_entry(p_claim uuid,p_app uuid,p_environment uuid,p_job uuid,p_digest text)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
begin
  if p_digest is null or p_digest !~ '^[0-9a-f]{64}$' then return false; end if;
  if not amux.consume_environment_cron(p_claim,p_app,p_environment,p_job) then return false; end if;
  update amux.environment_cron_claims set entry_digest=p_digest where id=p_claim;
  return found;
end $$;

create function amux.redeem_cron_entry(p_claim uuid,p_app uuid,p_environment uuid,p_job uuid,p_digest text)
returns boolean language sql security definer set search_path=pg_catalog as $$
  with redeemed as (
    update amux.environment_cron_claims c set entry_digest=null
    from amux.app_cron_jobs j, amux.app_environments e
    where c.id=p_claim and c.app_id=p_app and c.environment_id=p_environment and c.job_id=p_job
      and c.entry_digest=p_digest and c.consumed_at>clock_timestamp()-interval '30 seconds'
      and j.id=c.job_id and j.updated_at=c.job_updated_at
      and e.id=c.environment_id and e.current_deployment_id=c.deployment_id
      and e.binding_revision=c.binding_revision
      and amux.runtime_entry(p_app,e.id,null)->>'auth_mode'='none'
      and exists(select from amux.app_environment_migrations m where m.app_id=p_app and m.initial_environment_id<>e.id)
    returning c.id
  ) select exists(select from redeemed)
$$;

revoke all on function amux.issue_cron_entry(uuid,uuid,uuid,uuid,text),
  amux.redeem_cron_entry(uuid,uuid,uuid,uuid,text) from public,anon,authenticated;
grant execute on function amux.issue_cron_entry(uuid,uuid,uuid,uuid,text),
  amux.redeem_cron_entry(uuid,uuid,uuid,uuid,text) to service_role;
