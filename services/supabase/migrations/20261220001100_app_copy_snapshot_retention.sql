alter table amux.app_copy_snapshots
  add column expires_at timestamptz not null default (clock_timestamp() + interval '24 hours');
create index app_copy_snapshots_expiry_idx on amux.app_copy_snapshots(expires_at, job_id);

create or replace function amux.app_copy_worker_snapshot(p_id uuid, p_token uuid)
returns jsonb language sql security definer set search_path = '' as $$
  select s.snapshot from amux.app_copy_snapshots s join amux.app_copy_jobs j on j.id = s.job_id
  where j.id = p_id and j.status = 'running'
    and j.lease_token = p_token and j.lease_until > clock_timestamp()
    and s.expires_at > clock_timestamp();
$$;

create or replace function amux.app_copy_release_snapshot()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- A verified worker can pause too. Refuse publication if its protected
  -- snapshot expired between verification and the final control-plane write.
  if new.status = 'succeeded' and new.status <> old.status
    and old.resources->'schemaProvisioned' = 'true'::jsonb
    and old.resources->>'snapshotRef' = old.id::text
    and not exists(select 1 from amux.app_copy_snapshots
      where job_id = old.id and expires_at > clock_timestamp()) then
    raise exception using errcode = '22023', message = 'app_copy_snapshot_invalid';
  end if;
  if new.status in ('succeeded','cleanup_pending','failed') and new.status <> old.status then
    delete from amux.app_copy_snapshots where job_id = new.id;
  end if;
  return null;
end;
$$;

create function amux.app_copy_sweep_expired_snapshots()
returns integer language plpgsql security definer set search_path = '' as $$
declare removed integer;
begin
  delete from amux.app_copy_snapshots where job_id in (
    select job_id from amux.app_copy_snapshots
    where expires_at <= clock_timestamp()
    order by expires_at, job_id limit 64 for update skip locked
  );
  get diagnostics removed = row_count;
  return removed;
end;
$$;
revoke all on function amux.app_copy_sweep_expired_snapshots() from public, anon, authenticated, service_role;
grant execute on function amux.app_copy_sweep_expired_snapshots() to service_role;
