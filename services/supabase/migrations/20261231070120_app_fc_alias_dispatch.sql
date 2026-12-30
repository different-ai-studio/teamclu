-- Same owner as M2. A crash between the alias write and its local ACK
-- can be reconciled by verifying the SDK's random marker against this hash.
alter table amux.app_environment_fc_switches
  add column alias_marker_digest text check(alias_marker_digest ~ '^[a-f0-9]{64}$'),
  add column alias_rejected boolean not null default false,
  add constraint fc_rejected_stays_pending check(not alias_rejected or
    (alias_marker_digest is not null and alias_dispatched_at is null and phase='alias'));

create function amux.fc_alias_dispatch(p_user uuid,p_app uuid,p_environment uuid,p_fence jsonb,
  p_step text,p_hash text,p_digest text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  data jsonb;
  s amux.app_environment_fc_switches;
begin
  -- Take M2's environment/operation locks and recheck the request, live
  -- authority, publisher, deployment and bindings before any checkpoint.
  data:=amux.fc_reconcile(p_user,p_app,p_environment,p_fence,
    case when p_step='dispatched' then 'dispatched' else 'read' end,p_hash);
  select * into strict s from amux.app_environment_fc_switches where operation_id=(data->>'operationId')::uuid;
  if p_step in ('prepare','rejected') then
    if s.phase<>'alias' or s.from_version is null or s.alias_dispatched_at is not null or s.alias_rejected
      or p_digest is null or p_digest !~ '^[a-f0-9]{64}$'
      or (p_step='prepare' and s.alias_marker_digest is not null)
      or (p_step='rejected' and s.alias_marker_digest is distinct from p_digest)
      then raise exception 'fc_dispatch_conflict' using errcode='PT409'; end if;
    update amux.app_environment_fc_switches set alias_marker_digest=p_digest,alias_rejected=(p_step='rejected')
      where operation_id=s.operation_id returning * into s;
  elsif p_step is null or p_step not in ('read','dispatched') or p_digest is not null then
    raise exception 'fc_dispatch_conflict' using errcode='PT409';
  end if;
  return data||jsonb_build_object('markerDigest',s.alias_marker_digest,'rejected',s.alias_rejected);
end $$;
revoke all on function amux.fc_alias_dispatch(uuid,uuid,uuid,jsonb,text,text,text) from public,anon,authenticated;
grant execute on function amux.fc_alias_dispatch(uuid,uuid,uuid,jsonb,text,text,text) to service_role;
