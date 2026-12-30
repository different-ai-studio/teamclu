-- Only the Cloud API's trusted RPC can create requests and record decisions.
create table amux.app_change_requests (
  id uuid primary key default gen_random_uuid(),
  app_id uuid not null,
  environment_id uuid not null,
  source_environment_id uuid,
  release_id uuid references amux.app_releases(id),
  actor_id uuid not null,
  idempotency_key text not null,
  kind text not null check (kind in ('promotion','configuration','uninstall')),
  state text not null check (state in ('pending','rejected','cancelled','ready','running','released','incomplete')),
  markdown text not null,
  snapshot jsonb not null,
  digest text not null,
  target_sha text,
  forge_proof jsonb,
  created_at timestamptz not null default clock_timestamp(),
  decision text check (decision in ('approve','reject','cancel')),
  decided_by uuid,
  reason text,
  decided_at timestamptz,
  expires_at timestamptz,
  foreign key(app_id,environment_id) references amux.app_environments(app_id,id) on delete cascade,
  foreign key(app_id,source_environment_id) references amux.app_environments(app_id,id) on delete set null (source_environment_id),
  unique(environment_id,actor_id,idempotency_key),
  check (source_environment_id <> environment_id),
  check (kind='promotion' or source_environment_id is null),
  check (kind<>'promotion' or release_id is not null)
);
create index app_change_target on amux.app_change_requests(environment_id,created_at desc);
-- Identity preflight rows never authorize a deployment or block withdrawal.
create table amux.app_change_executions (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references amux.app_change_requests(id) on delete cascade,
  attempt integer not null check(attempt>0),
  user_id uuid not null,
  identity_only boolean not null default false,
  device_id text,
  host_generation_id text,
  agent_user_id uuid,
  agent_id uuid,
  session_id uuid,
  generation bigint not null,
  started_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  ended_at timestamptz,
  receipt_ids uuid[] not null default '{}',
  error_code text,
  unique(request_id,attempt),
  check ((agent_id is null)=(session_id is null)),
  check (expires_at>started_at)
);
create index app_change_execution_session on amux.app_change_executions(session_id);
create unique index app_change_one_active on amux.app_change_executions(request_id) where ended_at is null;
alter table amux.app_change_requests enable row level security;
alter table amux.app_change_executions enable row level security;
revoke all on amux.app_change_requests,amux.app_change_executions from public,anon,authenticated,service_role;

create function amux.change_request_json(r amux.app_change_requests) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('id',r.id,'appId',r.app_id,'appEnvironmentId',r.environment_id,
   'sourceEnvironmentId',r.snapshot->'sourceEnvironmentId','releaseId',r.release_id,
   'actorId',r.actor_id,'kind',r.kind,'state',r.state,'markdown',r.markdown,
   'snapshot',r.snapshot,'digest',r.digest,'createdAt',r.created_at,'decision',r.decision,
   'decidedBy',r.decided_by,'reason',r.reason,'decidedAt',r.decided_at,'expiresAt',r.expires_at,
   'targetSha',r.target_sha,'forgeProof',r.forge_proof)
$$;
revoke all on function amux.change_request_json(amux.app_change_requests) from public,anon,authenticated,service_role;

-- Environment purge cascades through requests. B2 references are polymorphic
-- so their cleanup cannot be expressed as a foreign key.
create function amux.drop_change_hold() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  delete from amux.app_release_references where kind='approval' and release_id=old.release_id and reference_id=old.id;
  return old;
end $$;
revoke all on function amux.drop_change_hold() from public,anon,authenticated,service_role;
create trigger drop_change_hold after delete on amux.app_change_requests
  for each row execute function amux.drop_change_hold();
