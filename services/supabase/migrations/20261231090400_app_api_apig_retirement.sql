-- Durable proof for a single gateway. Provider-only undeploy has no key.
create table amux.app_api_apig_exits (
 request_id uuid, operation_id uuid not null, gateway uuid not null references amux.app_api_apig_gateways,
 kind text not null check(kind in ('rotate','undeploy')), app_id uuid not null, environment_id uuid not null,
 actor_id uuid not null, generation bigint not null, binding_revision bigint not null,
 reservation_id uuid, secret_id uuid, consumer_id text, affected integer not null,
 requested_at timestamptz not null default clock_timestamp(), acknowledged_at timestamptz,
 superseded_by uuid,
 pending boolean generated always as (acknowledged_at is null and superseded_by is null) stored,
 check(superseded_by is null or (kind='rotate' and acknowledged_at is null and superseded_by<>operation_id)),
 foreign key(superseded_by,gateway) references amux.app_api_apig_exits(operation_id,gateway) deferrable initially deferred,
 due_at timestamptz not null default clock_timestamp(), primary key(operation_id,gateway),
 check((kind='rotate')=(request_id is not null)),
 check((reservation_id is null)=(secret_id is null)), check(kind='undeploy' or reservation_id is not null)
);
create unique index apig_exit_pending on amux.app_api_apig_exits(gateway,environment_id) where pending;
create unique index apig_rotate_request on amux.app_api_apig_exits(request_id) where kind='rotate';
alter table amux.app_api_apig_exits enable row level security;
revoke all on amux.app_api_apig_exits from public,anon,authenticated,service_role;

-- The B1 capture still supplies its immutable withdrawal and retirement rows.
-- Avoid queuing a Kong publication for an APIG caller.
create function amux.apig_skip_kong_exit() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select from amux.app_api_apig_gateways where gateway_environment_id=new.gateway_environment_id) then
   if exists(select from amux.app_api_scoped_withdrawals w where w.operation_id=new.operation_id
      and w.gateway_environment_id=new.gateway_environment_id and (w.role<>'caller' or not exists(
        select from amux.app_api_apig_rules r where r.reservation_id=w.reservation_id)))
     then raise exception 'mixed_gateway_identity' using errcode='55000'; end if;
   return null;
 end if;
 return new;
end $$;
create trigger apig_skip_kong_exit before insert on amux.app_api_withdrawal_queue
 for each row execute function amux.apig_skip_kong_exit();

create function amux.apig_capture_exit() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select from amux.app_api_apig_exits where environment_id=new.environment_id and pending)
   then raise exception 'apig_exit_pending' using errcode='55000'; end if;
 -- Never freeze a peer deployment against an identity being replaced.
 if new.kind='deploy' and exists(
   select from amux.app_api_apig_exits x join amux.app_api_apig_rules r using(reservation_id)
   join amux.app_api_environment_edges e on e.id=r.edge_id
   where x.kind='rotate' and x.pending and r.target_environment_id=new.environment_id
     and e.revoked_at is null) then raise exception 'apig_exit_pending' using errcode='55000'; end if;
 if new.kind<>'undeploy' then return new; end if;
 -- Include already revoked routes with an outstanding withdrawal, even for a keyless target.
 insert into amux.app_api_apig_exits(operation_id,gateway,kind,app_id,environment_id,actor_id,generation,
   binding_revision,reservation_id,secret_id,consumer_id,affected)
 select new.id,x.g,'undeploy',new.app_id,new.environment_id,new.actor_id,new.generation,new.binding_revision,
   r.reservation_id,r.secret_id,c.consumer_id,0
 from (
   select gateway_environment_id g from amux.app_api_identity_retirements where operation_id=new.id
   union
   select gateway_environment_id from amux.app_api_apig_rules
     where new.environment_id in (caller_environment_id,target_environment_id)
 ) x join amux.app_api_apig_gateways g on g.gateway_environment_id=x.g
 left join amux.app_api_identity_retirements r on r.operation_id=new.id and r.gateway_environment_id=x.g and r.role='caller'
 left join amux.app_api_apig_consumers c on c.gateway_environment_id=x.g and c.caller_environment_id=new.environment_id
   and r.reservation_id is not null;
 if found then
   new.activation_retry_at:='infinity';
   with revoked as (
     update amux.app_api_environment_edges e set revoked_at=clock_timestamp(),current_request=null,confirmed_request=null
      where revoked_at is null and new.environment_id in (caller_app_environment_id,target_app_environment_id)
        and exists(select from amux.app_api_apig_rules where edge_id=e.id) returning id
   ) insert into amux.app_api_environment_edge_audit(edge_id,request_id,actor_id,action)
       select id,new.id,new.actor_id,'undeploy' from revoked;
 end if;
 return new;
end $$;
create trigger zz_apig_capture before insert on amux.app_environment_operations
 for each row execute function amux.apig_capture_exit();

create function amux.apig_require_exit() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select from amux.app_api_apig_exits where operation_id=old.id and kind='undeploy' and pending)
   then raise exception 'api_withdrawal_required' using errcode='55000'; end if;
 return new;
end $$;
create trigger apig_require_exit before update of snapshot,state,lease_until,finished_at on amux.app_environment_operations
 for each row when (old.kind='undeploy' and old.finished_at is null) execute function amux.apig_require_exit();

create function amux.app_api_apig_key_status(p_user uuid,p_app uuid,p_env uuid,p_gateway uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid; snapshot jsonb; rid uuid; n integer; delivered boolean;
begin
 perform amux.lock_environment_snapshots(array[p_app],array[p_env]);
 select x.id into actor from amux.apps a join amux.actors x on x.team_id=a.team_id
   where a.id=p_app and x.user_id=p_user and x.actor_type='member';
 if actor is null then raise exception 'app_api_forbidden' using errcode='PT403'; end if;
 snapshot:=amux.read_environment_snapshot(actor,p_app,p_env);
 if not amux.app_api_environment_admin(actor,snapshot) then raise exception 'app_api_forbidden' using errcode='PT403'; end if;
 select reservation_id into rid from amux.app_api_environment_identities i
   where i.app_id=p_app and i.app_environment_id=p_env and i.environment_id=p_gateway and role='caller'
     and exists(select from amux.app_api_apig_rules r where r.reservation_id=i.reservation_id);
 if rid is null then raise exception 'missing_caller' using errcode='PT404'; end if;
 select count(*) into n from amux.app_api_apig_rules r join amux.app_api_environment_edges e on e.id=r.edge_id
   where r.reservation_id=rid and e.revoked_at is null;
 begin
   delivered:=exists(select from jsonb_array_elements(amux.app_api_b1_serving(p_app,p_env,p_gateway)#>'{material,callers}') c
      where c->>'mode'='apig' and c#>>'{binding,reservationId}'=rid::text);
 -- Serving uses the original deployer's snapshot. Their departure
 -- invalidates delivery evidence, not the current admin's permission.
 exception when sqlstate '55000' or sqlstate 'PT404' then delivered:=false;
 end;
 return jsonb_build_object('reservationId',rid,'affectedEdges',n,'status',case
   when exists(select from amux.app_api_apig_exits where reservation_id=rid and pending) then 'disabling'
   when delivered then 'available' else 'pending_deployment' end);
end $$;

-- Previous approval is authority only while that same member is an
-- environment administrator. A departed member no longer has a snapshot.
create function amux.app_api_apig_rotation_admin(p_actor uuid,p_app uuid,p_env uuid)
returns boolean language plpgsql set search_path=pg_catalog as $$
declare snapshot jsonb;
begin
 snapshot:=amux.read_environment_snapshot(p_actor,p_app,p_env);
 return (snapshot @> '{"lifecycle":"active","protected":false,"frozen":false}'
   and amux.app_api_environment_admin(p_actor,snapshot)) is true;
exception when sqlstate 'PT404' then return false;
end $$;
revoke all on function amux.app_api_apig_rotation_admin(uuid,uuid,uuid) from public,anon,authenticated,service_role;

create function amux.app_api_apig_rotate(p_user uuid,p_app uuid,p_env uuid,p_gateway uuid,p_request uuid,p_reservation uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare status jsonb; actor uuid; x amux.app_api_apig_exits; e amux.app_environments;
 prior amux.app_api_apig_exits; op uuid; sid uuid; cid text;
begin
 status:=amux.app_api_apig_key_status(p_user,p_app,p_env,p_gateway);
 select a.id into strict actor from amux.actors a join amux.apps t on t.team_id=a.team_id
   where t.id=p_app and a.actor_type='member' and a.user_id=p_user;
 select * into x from amux.app_api_apig_exits where request_id=p_request and kind='rotate';
 if found then
   if x.superseded_by is not null or (x.app_id,x.environment_id,x.gateway,x.reservation_id,x.actor_id) is distinct from
      (p_app,p_env,p_gateway,p_reservation,actor) then raise exception 'request_conflict' using errcode='PT409'; end if;
 else
   select * into strict e from amux.app_environments where app_id=p_app and id=p_env;
   select * into prior from amux.app_api_apig_exits where gateway=p_gateway and environment_id=p_env and pending for update;
   if p_request is null or not amux.app_api_apig_rotation_admin(actor,p_app,p_env)
     or (status->>'reservationId')::uuid is distinct from p_reservation
     or (prior.operation_id is null and (status->>'affectedEdges')::integer=0)
     or exists(select from amux.app_environment_operations where environment_id=p_env and finished_at is null)
     or exists(select from amux.app_api_apig_rules r join amux.app_environment_operations o
       on o.environment_id=r.target_environment_id and o.finished_at is null and o.kind='deploy'
       join amux.app_api_environment_edges edge on edge.id=r.edge_id
       where r.reservation_id=p_reservation and (edge.revoked_at is null or exists(
         select from amux.app_api_deploy_scopes d where d.operation_id=o.id and d.edge_id=r.edge_id)))
     then raise exception 'rotation_conflict' using errcode='PT409'; end if;
   select i.secret_id,c.consumer_id into sid,cid
     from amux.app_api_environment_identities i join amux.app_api_apig_consumers c
       on c.gateway_environment_id=i.environment_id and c.caller_environment_id=i.app_environment_id
     where (i.reservation_id,i.environment_id,i.app_id,i.app_environment_id,i.role,i.state)
       =(p_reservation,p_gateway,p_app,p_env,'caller','waiting_deploy') for update of i,c;
   if not found then raise exception 'rotation_conflict' using errcode='PT409'; end if;
   op:=gen_random_uuid();
   if prior.operation_id is not null then
     -- Replace an invalid approval only. Never carry a disable ACK
     -- across decisions or abandon the identity of a pending operation.
     if prior.kind<>'rotate' or prior.binding_revision>e.binding_revision
       or (prior.binding_revision=e.binding_revision
         and amux.app_api_apig_rotation_admin(prior.actor_id,p_app,p_env))
       or (prior.app_id,prior.generation,prior.reservation_id,prior.secret_id,prior.consumer_id)
         is distinct from (p_app,e.generation,p_reservation,sid,cid)
       then raise exception 'rotation_conflict' using errcode='PT409'; end if;
     update amux.app_api_apig_exits set superseded_by=op
       where operation_id=prior.operation_id and gateway=p_gateway;
   end if;
   insert into amux.app_api_apig_exits(request_id,operation_id,gateway,kind,app_id,environment_id,actor_id,generation,
     binding_revision,reservation_id,secret_id,consumer_id,affected)
     values(p_request,op,p_gateway,'rotate',p_app,p_env,actor,e.generation,e.binding_revision,
       p_reservation,sid,cid,(status->>'affectedEdges')::integer) returning * into x;
 end if;
 return jsonb_build_object('requestId',p_request,'status',case when x.pending then 'disabling'
   else 'pending_deployment' end,'affectedEdges',x.affected);
end $$;

-- Block new writes as soon as rotation is requested. Withdrawal tasks still run.
alter function amux.app_api_apig_context(amux.app_api_environment_edges) rename to app_api_apig_delivery;
create function amux.app_api_apig_context(e amux.app_api_environment_edges)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select from amux.app_api_apig_exits x where x.gateway=e.gateway_environment_id
    and x.environment_id in (e.caller_app_environment_id,e.target_app_environment_id) and x.pending)
   then return null; end if;
 return amux.app_api_apig_delivery(e);
end $$;

create function amux.app_api_apig_exit_proof(x amux.app_api_apig_exits)
returns jsonb language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('kind',x.kind,'operationId',x.operation_id,'gatewayEnvironmentId',x.gateway,
    'appId',x.app_id,'appEnvironmentId',x.environment_id,'reservationId',x.reservation_id,
    'secretId',x.secret_id,'consumerId',x.consumer_id,'generation',x.generation::text,
    'bindingRevision',x.binding_revision::text,'instanceId',g.instance_id,
    'namespace',jsonb_build_object('accountId',g.account_id,'region',g.region,
       'httpApiId',g.http_api_id,'environmentId',g.apig_environment_id))
 from amux.app_api_apig_gateways g where g.gateway_environment_id=x.gateway and x.pending
 -- Rotation can disable the old Consumer independently of APIG route
 -- cleanup. It cannot retire an identity whose old Kong denial is stale.
 and not exists(
    select from amux.app_api_apig_rules r join amux.app_api_environment_edges e on e.id=r.edge_id
    where r.gateway_environment_id=x.gateway and e.revoked_at is not null
      and (case when x.kind='rotate' then r.reservation_id=x.reservation_id
         else x.environment_id in (r.caller_environment_id,r.target_environment_id) end)
      and amux.app_api_apig_old_entries_clear(e.id) is not true)
 and (x.kind='rotate' or not exists(
    select from amux.app_api_apig_rules r join amux.app_api_environment_edges e on e.id=r.edge_id
    where r.gateway_environment_id=x.gateway and x.environment_id in (r.caller_environment_id,r.target_environment_id)
      and (e.revoked_at is null or not exists(select from amux.app_api_apig_jobs j where j.edge_id=e.id
        and j.generation=r.revision and j.withdrawal and j.state='succeeded')
       or exists(select from amux.app_api_apig_jobs j where j.edge_id=e.id and not j.withdrawal and j.recheck_after is not null))))
$$;

create function amux.app_api_apig_exit_next(p_gateway uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare x amux.app_api_apig_exits;
begin
 select * into x from amux.app_api_apig_exits q where q.gateway=p_gateway and q.pending
   and q.due_at<=clock_timestamp() and amux.app_api_apig_exit_proof(q) is not null
   order by q.due_at,q.operation_id limit 1 for update skip locked;
 if not found then return null; end if;
 update amux.app_api_apig_exits set due_at=clock_timestamp()+interval '30 seconds'
   where operation_id=x.operation_id and gateway=x.gateway;
 return amux.app_api_apig_exit_proof(x);
end $$;

create function amux.app_api_apig_exit_current(p_proof jsonb)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare x amux.app_api_apig_exits;
begin
 perform amux.lock_environment_snapshots(array[(p_proof->>'appId')::uuid],array[(p_proof->>'appEnvironmentId')::uuid]);
 select * into x from amux.app_api_apig_exits where operation_id=(p_proof->>'operationId')::uuid
    and gateway=(p_proof->>'gatewayEnvironmentId')::uuid and pending for update;
 if not found or amux.app_api_apig_exit_proof(x) is distinct from p_proof then return false; end if;
 if x.kind='undeploy' then
   return exists(select from amux.app_environment_operations o join amux.app_environments e on e.id=o.environment_id
     where o.id=x.operation_id and o.kind='undeploy' and o.finished_at is null and o.attempt_id is null
      and (o.app_id,o.environment_id,o.generation,o.binding_revision)=(x.app_id,x.environment_id,x.generation,x.binding_revision)
      and (e.generation,e.binding_revision)=(x.generation,x.binding_revision));
 end if;
 if not exists(select from amux.app_environments e where e.id=x.environment_id and e.app_id=x.app_id
     and (e.generation,e.binding_revision)=(x.generation,x.binding_revision)
     and not e.protected and not e.frozen and e.lifecycle='active')
   or not amux.app_api_apig_rotation_admin(x.actor_id,x.app_id,x.environment_id)
   then return false; end if;
 return exists(select from amux.app_api_environment_identities i where i.reservation_id=x.reservation_id
    and i.secret_id=x.secret_id and i.state='waiting_deploy' and i.role='caller')
   and not exists(select from amux.app_environment_operations o where o.environment_id=x.environment_id and o.finished_at is null);
end $$;

-- The only additional delete case is the exact disabled caller during the
-- rotation transaction. Legacy identity guards and tombstones still apply.
create or replace function amux.api_retirement_guard() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_op='DELETE' then
    if old.role='caller' and exists(
      select from amux.app_api_apig_exits x join amux.app_api_identity_retirements r
        on r.reservation_id=x.reservation_id and r.operation_id=x.operation_id
      where x.kind='rotate' and x.acknowledged_at is not null and r.retired_at is null
        and r.acknowledged_at=x.acknowledged_at and r.revision=old.revision and r.version=old.version
        and (x.app_id,x.environment_id,x.gateway,x.reservation_id,x.secret_id)=
          (old.app_id,old.app_environment_id,old.environment_id,old.reservation_id,old.secret_id))
      then return old; end if;
    if not exists(select from amux.app_api_identity_retirements r
        join amux.app_environment_operations o on o.id=r.operation_id
        where r.reservation_id=old.reservation_id and r.retired_at is null and r.acknowledged_at is not null
        and o.state='succeeded' and o.kind='undeploy' and o.finished_at is not null
        and (o.app_id,o.environment_id,o.generation,o.binding_revision)=
            (old.app_id,old.app_environment_id,r.generation,r.binding_revision)
        and (r.gateway_environment_id,r.role,r.secret_id,r.key_id,r.thumbprint,r.version,r.revision)
          is not distinct from (old.environment_id,old.role,old.secret_id,old.key_id,old.thumbprint,old.version,old.revision))
    then raise exception 'immutable_identity' using errcode='23514'; end if;
    return old;
  end if;
  if exists(select from amux.app_api_identity_retirements r where r.reservation_id=new.reservation_id
    or r.secret_id=new.secret_id or r.thumbprint=new.thumbprint
    or (r.gateway_environment_id=new.environment_id and r.key_id=new.key_id)
    or r.ciphertext_digest=(select sha256(convert_to(ciphertext,'UTF8')) from amux.app_secrets where id=new.secret_id))
  then raise exception 'retired_identity' using errcode='23514'; end if;
  return new;
end $$;
create function amux.app_api_apig_exit_finish(p_proof jsonb,p_secret uuid,p_ciphertext text)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare x amux.app_api_apig_exits; stamp timestamptz:=clock_timestamp(); rid uuid; changed record;
begin
 if not amux.app_api_apig_exit_current(p_proof) then return false; end if;
 select * into strict x from amux.app_api_apig_exits where operation_id=(p_proof->>'operationId')::uuid
    and gateway=(p_proof->>'gatewayEnvironmentId')::uuid;
 update amux.app_api_apig_exits set acknowledged_at=stamp where operation_id=x.operation_id and gateway=x.gateway;
 if x.reservation_id is not null then
   update amux.app_api_apig_consumers set consumer_id=null
     where gateway_environment_id=x.gateway and caller_environment_id=x.environment_id
       and consumer_id is not distinct from x.consumer_id;
   if not found then raise exception 'consumer_changed' using errcode='PT409'; end if;
 end if;
 if x.kind='undeploy' then
   if p_secret is not null or p_ciphertext is not null then raise exception 'unexpected_secret'; end if;
   if x.reservation_id is not null then
     update amux.app_api_identity_retirements set acknowledged_at=stamp
       where operation_id=x.operation_id and gateway_environment_id=x.gateway
       and reservation_id=x.reservation_id and secret_id=x.secret_id and generation=x.generation
       and binding_revision=x.binding_revision and acknowledged_at is null;
     if not found then raise exception 'missing_retirement'; end if;
     update amux.app_api_scoped_withdrawals set acknowledged_at=stamp,observed_at=stamp,gateway_generation=x.generation,
       snapshot_hash=encode(sha256(convert_to(p_proof::text,'UTF8')),'hex')
       where operation_id=x.operation_id and gateway_environment_id=x.gateway
       and reservation_id=x.reservation_id and secret_id=x.secret_id and generation=x.generation
       and binding_revision=x.binding_revision and acknowledged_at is null;
     if not found then raise exception 'missing_withdrawal'; end if;
   end if;
   update amux.app_environment_operations set activation_retry_at=null where id=x.operation_id
     and not exists(select from amux.app_api_apig_exits where operation_id=x.operation_id and pending)
     and not exists(select from amux.app_api_scoped_withdrawals where operation_id=x.operation_id and acknowledged_at is null);
   return true;
 end if;

 -- The old Consumer was disabled and read back before this transaction.
 insert into amux.app_api_identity_retirements(reservation_id,operation_id,app_id,app_environment_id,
   gateway_environment_id,role,generation,binding_revision,revision,version,secret_id,ciphertext_digest,suspended_at,acknowledged_at)
 select i.reservation_id,x.operation_id,x.app_id,x.environment_id,x.gateway,'caller',x.generation,x.binding_revision,
   i.revision,i.version,x.secret_id,sha256(convert_to(s.ciphertext,'UTF8')),x.requested_at,stamp
 from amux.app_api_environment_identities i join amux.app_secrets s on s.id=i.secret_id
 where i.reservation_id=x.reservation_id and i.secret_id=x.secret_id;
 if not found then raise exception 'missing_identity'; end if;
 delete from amux.app_api_environment_identities where reservation_id=x.reservation_id;
 delete from amux.app_secrets where id=x.secret_id;
 update amux.app_api_identity_retirements set retired_at=stamp where reservation_id=x.reservation_id;
 if not exists(select from amux.app_api_apig_rules r join amux.app_api_environment_edges e on e.id=r.edge_id
       where r.reservation_id=x.reservation_id and e.revoked_at is null) then return true; end if;
 if p_secret is null or (p_ciphertext ~ '^[A-Za-z0-9+/]{95}=$') is not true then raise exception 'invalid_candidate'; end if;
 rid:=amux.app_api_issue_environment_caller(x.gateway,x.app_id,x.environment_id,x.generation,x.operation_id,p_secret,p_ciphertext);
 for changed in update amux.app_api_apig_rules r set reservation_id=rid,revision=revision+1,rule_id=null
     where r.reservation_id=x.reservation_id and exists(select from amux.app_api_environment_edges e
       where e.id=r.edge_id and e.revoked_at is null)
     returning r.edge_id,r.revision loop
   update amux.app_api_apig_jobs set state='superseded',lease_token=null,lease_owner=null,lease_until=null
     where edge_id=changed.edge_id and state in ('running','queued');
   insert into amux.app_api_apig_jobs(environment_id,team_id,app_id,generation,edge_id,withdrawal)
     select x.gateway,e.team_id,e.target_app_id,changed.revision,e.id,false from amux.app_api_environment_edges e
       where e.id=changed.edge_id;
 end loop;
 return true;
end $$;

revoke all on function amux.apig_skip_kong_exit(),amux.apig_capture_exit(),amux.apig_require_exit(),
 amux.app_api_apig_exit_proof(amux.app_api_apig_exits),amux.app_api_apig_context(amux.app_api_environment_edges),
 amux.app_api_apig_key_status(uuid,uuid,uuid,uuid),amux.app_api_apig_rotate(uuid,uuid,uuid,uuid,uuid,uuid),
 amux.app_api_apig_exit_next(uuid),amux.app_api_apig_exit_current(jsonb),amux.app_api_apig_exit_finish(jsonb,uuid,text)
 from public,anon,authenticated,service_role;
grant execute on function amux.app_api_apig_key_status(uuid,uuid,uuid,uuid),
 amux.app_api_apig_rotate(uuid,uuid,uuid,uuid,uuid,uuid),
 amux.app_api_apig_exit_next(uuid),amux.app_api_apig_exit_current(jsonb),amux.app_api_apig_exit_finish(jsonb,uuid,text)
 to service_role;
