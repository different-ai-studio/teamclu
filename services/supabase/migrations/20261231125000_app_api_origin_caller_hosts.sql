-- Only admission reads the target's serving proof. Never backfill existing
-- receipts from today's trigger or follow live edges while reading material.
alter table amux.app_api_deploy_scopes add column origin_host text;

create function amux.app_api_pin_caller_origin() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare target_app uuid; target_env uuid; endpoint text;
begin
 new.origin_host:=null;
 select e.target_app_id,e.target_app_environment_id into target_app,target_env
 from amux.app_api_environment_edges e join amux.app_api_apig_rules r on r.edge_id=e.id
 where e.id=new.edge_id and e.caller_app_environment_id=new.environment_id
   and e.gateway_environment_id=new.gateway_environment_id and r.origin_mode;
 if found then
   -- upstream_origin is constrained to an HTTPS FC private hostname.
   -- Mirror B1's physical proof, independent of the peer's outgoing
   -- credentials. Both ends may rotate before either can redeploy.
   -- Only delivery requires a current, accepted origin credential.
   select origin.upstream_origin into endpoint
   from amux.app_environments e
   join amux.app_environment_migrations m on m.app_id=e.app_id and m.phase='active'
   join amux.app_environment_deployments d on d.environment_id=e.id and d.verified_id=e.current_deployment_id
     and d.id=e.current_deployment_id and d.status='succeeded' and d.finished_at is not null
   join amux.app_environment_operations o on o.app_id=e.app_id and o.environment_id=e.id and o.attempt_id=d.id
     and o.kind='deploy' and o.state='succeeded' and o.finished_at is not null and o.generation=d.generation
     and o.snapshot->>'configRevision' is not distinct from d.config_ref and o.source_sha=d.git_sha
   join amux.app_api_b1_receipts r on r.attempt_id=d.id and r.operation_id=o.id and r.environment_id=e.id
     and r.app_id=e.app_id and r.release_id=d.release_id
     and (r.apig_delivery_epoch is null or r.apig_delivery_epoch=e.api_serving_epoch)
   join amux.app_releases l on l.id=d.release_id and l.app_id=e.app_id
     and l.manifest_digest='sha256:'||encode(sha256(convert_to(l.manifest::text,'UTF8')),'hex')
   join amux.runtime_app(target_app,target_env) a on a.id=e.app_id and a.fc_region='cn-hangzhou' and a.fc_status='live'
   join amux.app_api_scoped_origins origin on origin.app_environment_id=e.id and origin.attempt_id=d.id
     and a.fc_endpoint in (origin.upstream_origin,origin.upstream_origin||'/')
   join amux.app_environment_bindings f on f.environment_id=e.id and f.purpose='function'
     and f.external_id=origin.function_id and f.external_id=r.receipt->>'functionId'
     and f.evidence->>'functionName'=a.fc_function_name
   join amux.app_api_origin_deployments pin on pin.operation_id=o.id
   join amux.app_secrets k on k.id=pin.secret_id and k.app_id=e.app_id and k.app_environment_id=e.id
     and k.kind='app_api_origin_key' and k.revoked_at is null
     and pin.credential_revision in (k.credential_revision,k.previous_origin_revision)
   join amux.app_api_scoped_placements p on p.app_id=e.app_id and p.app_environment_id=e.id
     and p.gateway_environment_id=new.gateway_environment_id
   join amux.app_api_apig_gateways g on g.gateway_environment_id=p.gateway_environment_id
     and g.account_id=f.account_id and g.region=a.fc_region
   where e.id=target_env and e.app_id=target_app and e.lifecycle='active' and not e.frozen and not e.protected
     and (select count(*)=3 and count(distinct b.purpose)=3 and bool_and((b.is_exclusive
       and b.account_id=f.account_id and b.region=a.fc_region and b.infra_profile is not distinct from a.infra_profile
       and b.subpath='' and b.resource_locator=b.purpose||':'||b.external_id and b.generation<=d.generation
       and case b.purpose when 'function' then b.external_id=origin.function_id
         when 'trigger' then b.external_id=origin.trigger_id when 'function_address' then b.external_id=a.fc_function_name end) is true)
       from amux.app_environment_bindings b where b.environment_id=e.id and b.purpose in ('function','trigger','function_address'));
   if endpoint is null then raise exception 'b1_binding_changed' using errcode='55000'; end if;
   new.origin_host:=substr(endpoint,9);
 end if;
 return new;
end $$;
revoke all on function amux.app_api_pin_caller_origin() from public,anon,authenticated,service_role;
create trigger pin_caller_origin before insert on amux.app_api_deploy_scopes
 for each row when (new.approved_scope->>'mode'='apig') execute function amux.app_api_pin_caller_origin();

-- Extend the previous digest only for deployments that actually supplied
-- DNS hosts. FC3-only deployments and pre-upgrade receipts remain identical.
alter function amux.app_api_b1_material(uuid) rename to app_api_b1_base_material;
revoke all on function amux.app_api_b1_base_material(uuid) from public,anon,authenticated,service_role;
create function amux.app_api_b1_material(p_operation uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare m jsonb; callers jsonb; h text;
begin
 m:=amux.app_api_b1_base_material(p_operation);
 if m is null or not exists(select from amux.app_api_deploy_scopes
     where operation_id=p_operation and origin_host is not null) then return m; end if;
 with hosts as (
   select s.approved_scope->'callerIdentity' binding,
     jsonb_object_agg(e.target_app_environment_id::text,s.origin_host) origins
   from amux.app_api_deploy_scopes s join amux.app_api_environment_edges e on e.id=s.edge_id
   where s.operation_id=p_operation and s.origin_host is not null
   group by 1
 )
 select jsonb_agg(case when origins is null then item else item||jsonb_build_object('originHosts',origins) end order by n)
 into callers from jsonb_array_elements(m->'callers') with ordinality c(item,n)
 left join hosts on item->>'mode'='apig' and item->'binding'=hosts.binding;
 h:='sha256:'||encode(sha256(convert_to(jsonb_build_array(m->>'identityDigest',callers)::text,'UTF8')),'hex');
 return m||jsonb_build_object('callers',callers,'identityDigest',h);
end $$;
revoke all on function amux.app_api_b1_material(uuid) from public,anon,authenticated,service_role;

create or replace function amux.app_api_b1_deployment(p_user uuid,p_fence jsonb,p_request_hash text,p_release uuid,p_recovery jsonb)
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
 -- Old workers must not silently ignore the additional Host requirement.
 return m||jsonb_build_object('callers',coalesce((
   select jsonb_agg(case when item ? 'originHosts' then item||'{"mode":"apig-dns"}'::jsonb else item end order by n)
   from jsonb_array_elements(m->'callers') with ordinality c(item,n)
 ),'[]'::jsonb));
end $$;

-- Verify the actual caller receipt against the current target. A matching
-- target UUID alone cannot establish that its Host header was injected.
create or replace function amux.app_api_apig_delivery(e amux.app_api_environment_edges)
returns jsonb language plpgsql set search_path=pg_catalog as $$
declare b jsonb; c jsonb; origin jsonb; s jsonb; placement jsonb;
begin
 if e.revoked_at is not null or e.scoped_projection then return null; end if;
 if not exists(select from amux.app_api_apig_rules where edge_id=e.id and origin_mode) then
   if exists(select from amux.app_secrets where app_environment_id=e.target_app_environment_id and kind='app_api_origin_key')
     then return null; end if;
   return amux.app_api_fc3_delivery(e);
 end if;
 if exists(select from amux.app_environment_operations where environment_id=e.caller_app_environment_id and finished_at is null)
   then return null; end if;
 placement:=amux.app_api_scoped_placement(e.actor_id,e.caller_app_id,e.caller_app_environment_id,
   e.target_app_id,e.target_app_environment_id,e.operation_id,e.method,e.path);
 if (placement#>'{caller,gatewayEnvironmentIds}' ? e.gateway_environment_id::text
   and placement#>'{target,gatewayEnvironmentIds}' ? e.gateway_environment_id::text) is not true then return null; end if;
 s:=amux.app_api_resolve_environment_edge(e.actor_id,e.caller_app_id,e.caller_app_environment_id,
   e.target_app_id,e.target_app_environment_id,e.operation_id,e.method,e.path);
 if (s->>'gatewayEnvironmentId',s->>'teamId',s->>'routeId',s->>'bindingVersion') is distinct from
   (e.gateway_environment_id::text,e.team_id::text,e.initial_scope->>'routeId',e.initial_scope->>'bindingVersion')
 then return null; end if;
 b:=amux.app_api_scoped_binding(e.gateway_environment_id,e.caller_app_id,e.caller_app_environment_id,'caller');
 if not exists(select from amux.app_api_apig_rules where edge_id=e.id and reservation_id=(b->>'reservationId')::uuid)
   then return null; end if;
 c:=amux.app_api_b1_serving(e.caller_app_id,e.caller_app_environment_id,e.gateway_environment_id);
 origin:=amux.app_api_origin_binding(e.target_app_id,e.target_app_environment_id,e.gateway_environment_id);
 if not exists(select from jsonb_array_elements(c#>'{material,callers}') item where item->>'mode'='apig'
   and item->'binding'=b and item->'targets' ? e.target_app_environment_id::text
   and 'https://'||(item->'originHosts'->>e.target_app_environment_id::text)=origin->>'endpoint') then return null; end if;
 if origin is null or not exists(select from amux.app_api_origin_checks where environment_id=e.target_app_environment_id
     and status='passed' and binding-'bindingRevision'=origin-'bindingRevision')
 then return null; end if;
 return s||jsonb_build_object('apigReady',true,'originBinding',origin,'callerIdentity',b,
   'callerEpoch',(c->>'apiServingEpoch')::bigint,'targetEpoch',(origin->>'servingEpoch')::bigint);
exception when sqlstate 'PT403' or sqlstate 'PT404' or sqlstate 'PT409' or sqlstate '55000' then return null;
end $$;
