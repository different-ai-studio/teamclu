-- Only the receipt persists. No private material, URLs from a client or
-- unverified observations may be copied into the serving ledger.
create table amux.app_api_b1_receipts (
  attempt_id uuid primary key, operation_id uuid not null unique,
  environment_id uuid not null, app_id uuid not null, release_id uuid not null,
  identity_digest text not null, receipt jsonb not null, recovery jsonb,
  foreign key(environment_id,attempt_id) references amux.app_environment_deployments(environment_id,verified_id) on delete cascade
);
alter table amux.app_api_b1_receipts enable row level security;
revoke all on amux.app_api_b1_receipts from public,anon,authenticated,service_role;

-- Rebuild by original approved edge IDs. Never replace an approved identity
-- with a newer credential or silently discard an unavailable member.
create function amux.app_api_b1_material(p_operation uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare
 o amux.app_environment_operations; m jsonb; b jsonb; k jsonb; item record;
 c jsonb:='[]'; p jsonb:='[]'; h text; targets jsonb;
begin
 select * into strict o from amux.app_environment_operations where id=p_operation and kind='deploy';
 select jsonb_build_object('teamId',a.team_id,'manifest',l.manifest,'manifestDigest',l.manifest_digest,
   'releaseId',l.id,'configRef',d.config_ref) into m
 from amux.app_environment_deployments d join amux.apps a on a.id=o.app_id
 join amux.app_releases l on l.id=d.release_id and l.app_id=o.app_id
 where d.id=o.attempt_id and d.environment_id=o.environment_id and d.generation=o.generation
   and d.actor_id=o.actor_id and d.git_sha=o.source_sha and d.artifact_digest=l.manifest#>>'{artifact,digest}'
   and d.config_ref is not distinct from (o.snapshot->>'configRevision')
   and l.manifest->'source'=o.snapshot->'sourcePin'
   and l.manifest_digest='sha256:'||encode(sha256(convert_to(l.manifest::text,'UTF8')),'hex');
 if m is null then raise exception 'stale_environment_operation' using errcode='55000'; end if;
 for item in
   select s.gateway_environment_id g, s.environment_id=e.caller_app_environment_id is_caller,
     case when s.environment_id=e.caller_app_environment_id then s.approved_scope->'callerIdentity'
       else s.approved_scope->'providerIdentity' end binding,
     array_agg(distinct e.target_app_environment_id) destinations
   from amux.app_api_deploy_scopes s join amux.app_api_environment_edges e on e.id=s.edge_id
   where s.operation_id=o.id group by 1,2,3 order by 1,2,3
 loop
   b:=amux.app_api_scoped_binding(item.g,o.app_id,o.environment_id,
     case when item.is_caller then 'caller' else 'provider' end);
   if b is null or b is distinct from item.binding then
     raise exception 'b1_binding_changed' using errcode='55000';
   end if;
   if item.is_caller then
     select jsonb_build_object('id',id,'app_id',app_id,'app_environment_id',app_environment_id,'kind',kind,
       'ciphertext',ciphertext,'encryption_version',encryption_version,'credential_revision',credential_revision,
       'revoked_at',revoked_at) into k from amux.app_secrets where id=(b->>'secretId')::uuid and revoked_at is null
       and app_id=o.app_id and app_environment_id=o.environment_id and credential_revision=(b->>'revision')::integer;
     select jsonb_agg(gateway_host order by gateway_host) into targets from amux.app_api_scoped_placements
       where gateway_environment_id=item.g and app_environment_id=any(item.destinations);
     if k is null or jsonb_array_length(targets) is distinct from cardinality(item.destinations)
       then raise exception 'b1_binding_changed' using errcode='55000'; end if;
     c:=c||jsonb_build_array(jsonb_build_object('binding',b,'secret',k,'targets',targets));
   else
     k:=amux.app_api_scoped_public_key(item.g,o.app_id,o.environment_id);
     if k is null or not (k @> jsonb_build_object('keyId',b->'keyId','thumbprint',b->'thumbprint','reservationId',b->'reservationId'))
       then raise exception 'b1_binding_changed' using errcode='55000'; end if;
     p:=p||jsonb_build_array(jsonb_build_object('binding',b,'key',k));
   end if;
 end loop;
 if c<>'[]' or p<>'[]' then
   h:='sha256:'||encode(sha256(convert_to(jsonb_build_array(o.id,o.attempt_id,c,p)::text,'UTF8')),'hex');
 end if;
 return m||jsonb_build_object('identityDigest',h,'callers',c,'providers',p);
end $$;

create function amux.app_api_b1_recovery_valid(op uuid,release uuid,recovery jsonb) returns boolean
language sql stable set search_path=pg_catalog as $$
 select coalesce(recovery,'null')=coalesce((select r.artifact from amux.app_release_archive_recoveries r
   join amux.app_environment_operations o on o.id=op and r.attempt_id=o.attempt_id
     and r.environment_id=o.environment_id and r.actor_id=o.actor_id
   where r.release_id=release order by recorded_at desc limit 1),'null'::jsonb)
$$;

create function amux.app_api_b1_deployment(p_user uuid,p_fence jsonb,p_request_hash text,p_release uuid,p_recovery jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare o amux.app_environment_operations; m jsonb;
begin
 select q.* into o from amux.app_environment_operations q join amux.actors a on a.id=q.actor_id
 where q.id=(p_fence->>'operationId')::uuid and q.state='deploying' and q.kind='deploy'
   and q.finished_at is null and q.request_hash=p_request_hash and a.user_id=p_user
   and p_fence=amux.operation_fence(q);
 if not found then raise exception 'stale_environment_operation' using errcode='55000'; end if;
 perform amux.assert_environment_fence(o.app_id,o.environment_id,o.id,o.generation);
 m:=amux.app_api_b1_material(o.id);
 if (m->>'releaseId')::uuid is distinct from p_release or
    not amux.app_api_b1_recovery_valid(o.id,p_release,p_recovery)
   then raise exception 'stale_environment_operation' using errcode='55000'; end if;
 return m;
end $$;

-- Called only by the original owner within the fenced success transaction,
-- after the verified deployment is present. A rejection rolls everything back.
create function amux.app_api_b1_record(op uuid,p_input jsonb) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare o amux.app_environment_operations; m jsonb; g jsonb:=p_input->'gateway'; r jsonb:=g->'receipt'; zip boolean;
begin
 select * into strict o from amux.app_environment_operations where id=op and kind='deploy';
 m:=amux.app_api_b1_material(op);
 zip:=m#>>'{manifest,artifact,kind}'='zip';
 if (m->>'identityDigest' is not null and g=jsonb_build_object('identityDigest',m->'identityDigest',
   'releaseId',m->'releaseId','recovery',g->'recovery','receipt',r)
   and amux.app_api_b1_recovery_valid(op,(m->>'releaseId')::uuid,g->'recovery')
   and r->>'deployMarker' ~ '^[a-f0-9]{32}$' and r->>'functionId' is not null
   and r=jsonb_build_object('functionId',p_input#>'{functionBinding,id}','deployMarker',r->>'deployMarker',
    'artifactKind',case when zip then 'fc-zip-checksum' else 'image-sha256' end,
    'artifactIdentity',case when zip then m#>>'{manifest,artifact,crc64}'
      else substr(m#>>'{manifest,artifact,digest}',8) end)) is not true
 then raise exception 'b1_evidence_required' using errcode='55000'; end if;
 insert into amux.app_api_b1_receipts values(o.attempt_id,o.id,o.environment_id,o.app_id,
    (m->>'releaseId')::uuid,m->>'identityDigest',r,nullif(g->'recovery','null'));
end $$;

revoke all on function amux.app_api_b1_record(uuid,jsonb),amux.app_api_b1_material(uuid),
 amux.app_api_b1_recovery_valid(uuid,uuid,jsonb),amux.app_api_b1_deployment(uuid,jsonb,text,uuid,jsonb)
 from public,anon,authenticated,service_role;
grant execute on function amux.app_api_b1_deployment(uuid,jsonb,text,uuid,jsonb) to service_role;
do $owner$
declare legacy name;
begin
 select pg_get_userbyid(proowner) into strict legacy from pg_proc
   where oid='amux.environment_operation(uuid,uuid,uuid,text,jsonb)'::regprocedure;
 if legacy in ('anon','authenticated','service_role') then raise exception 'unexpected_b1_owner'; end if;
 execute format('grant execute on function amux.app_api_b1_record(uuid,jsonb) to %I',legacy);
end $owner$;
