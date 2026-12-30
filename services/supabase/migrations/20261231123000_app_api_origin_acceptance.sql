-- A coalescing event queue. There is one active result per provider, not
-- one per document, gateway or grant. Only unknown outcomes auto-retry.
create table amux.app_api_origin_checks (
 environment_id uuid primary key references amux.app_environments(id) on delete cascade,
 status text not null default 'pending' check(status in ('pending','passed','failed','unknown')),
 checked_at timestamptz, failure text check(failure in ('binding','public','missing','wrong','positive','trigger','unavailable')),
 due_at timestamptz default clock_timestamp(), lease uuid, lease_until timestamptz,
 gateway uuid, binding jsonb, writing_until timestamptz,
 check((lease is null)=(lease_until is null))
);
alter table amux.app_api_origin_checks enable row level security;
revoke all on amux.app_api_origin_checks from public,anon,authenticated,service_role;
create index origin_due on amux.app_api_origin_checks(due_at) where due_at is not null;

create function amux.app_api_origin_enqueue() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare env uuid;
begin
 if tg_table_name='app_secrets' then
   env:=new.app_environment_id;
   if exists(select from amux.app_api_origin_checks where environment_id=env and writing_until>clock_timestamp())
     then raise exception 'app_api_origin_check_running' using errcode='PT409'; end if;
 else
   env:=new.id;
   if not exists(select from amux.app_secrets where app_environment_id=env and kind='app_api_origin_key')
     then return new; end if;
 end if;
 insert into amux.app_api_origin_checks(environment_id) values(env)
 on conflict(environment_id) do update set status='pending',due_at=clock_timestamp(),binding=null,
   lease=null,lease_until=null,gateway=null,checked_at=null,failure=null;
 return new;
end $$;
revoke all on function amux.app_api_origin_enqueue() from public,anon,authenticated,service_role;
create trigger origin_registered after insert or update of credential_revision,revoked_at on amux.app_secrets
 for each row when (new.kind='app_api_origin_key') execute function amux.app_api_origin_enqueue();
create trigger origin_serving after update of current_deployment_id on amux.app_environments
 for each row when (old.current_deployment_id is distinct from new.current_deployment_id)
 execute function amux.app_api_origin_enqueue();
insert into amux.app_api_origin_checks(environment_id)
 select app_environment_id from amux.app_secrets where kind='app_api_origin_key';

create function amux.app_api_origin_next(p_gateway uuid,p_seconds integer)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare c record; b jsonb; token uuid;
begin
 if (p_seconds between 1 and 300) is not true then raise exception 'invalid_lease' using errcode='PT422'; end if;
 for c in select q.environment_id env,p.app_id app from amux.app_api_origin_checks q
   join amux.app_api_scoped_placements p on p.app_environment_id=q.environment_id and p.gateway_environment_id=p_gateway
   where q.due_at<=clock_timestamp() and coalesce(q.writing_until,'-infinity')<=clock_timestamp() and (q.lease_until is null or q.lease_until<=clock_timestamp())
   order by q.due_at,q.environment_id loop
   begin
     perform amux.lock_environment_snapshots(array[c.app],array[c.env]);
     b:=amux.app_api_origin_binding(c.app,c.env,p_gateway);
     if b is null then raise no_data_found; end if;
     update amux.app_api_origin_checks set binding=b,gateway=p_gateway,writing_until=null,lease=gen_random_uuid(),
       lease_until=clock_timestamp()+make_interval(secs=>p_seconds)
       where environment_id=c.env and coalesce(writing_until,'-infinity')<=clock_timestamp()
         and due_at<=clock_timestamp() and (lease_until is null or lease_until<=clock_timestamp())
       returning lease into token;
     if not found then raise no_data_found; end if;
     return jsonb_build_object('appId',c.app,'appEnvironmentId',c.env,'gatewayEnvironmentId',p_gateway,
       'attemptId',b->'attemptId','lease',token,'secretId',b->'secretId','credentialRevision',b->'credentialRevision');
   exception when no_data_found or sqlstate 'PT404' then null;
   end;
 end loop;
 return null;
end $$;

create function amux.app_api_origin_current(p_environment uuid,p_lease uuid)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare app uuid; q amux.app_api_origin_checks;
begin
 select app_id into app from amux.app_environments where id=p_environment;
 if not found then return false; end if;
 perform amux.lock_environment_snapshots(array[app],array[p_environment]);
 select * into q from amux.app_api_origin_checks where environment_id=p_environment and lease=p_lease for update;
 return (found and q.binding=amux.app_api_origin_binding(app,p_environment,q.gateway)
   and q.lease_until>clock_timestamp()) is true;
exception when sqlstate 'PT404' then return false;
end $$;

create function amux.app_api_origin_finish(p_environment uuid,p_lease uuid,p_status text,p_failure text)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
begin
 if (p_status in ('passed','failed','unknown') and (p_status<>'passed' or p_failure is null)
   and (p_failure is null or p_failure in ('binding','public','missing','wrong','positive','trigger','unavailable')))
   is not true or not amux.app_api_origin_current(p_environment,p_lease) then return false; end if;
 update amux.app_api_origin_checks set status=p_status,failure=p_failure,checked_at=clock_timestamp(),
   due_at=case when p_status='unknown' then clock_timestamp()+interval '30 seconds' end,
   lease=null,lease_until=null where environment_id=p_environment and lease=p_lease and lease_until>clock_timestamp()
     and (p_status='unknown' or writing_until is null);
 return found;
end $$;

-- A new operation assignment bumps the B1 revision. It fences active leases
-- but cannot invalidate a completed application check on unchanged hardware.
create function amux.app_api_origin_passed(p_app uuid,p_environment uuid,p_gateway uuid)
returns boolean language sql stable set search_path=pg_catalog as $$
 select exists(select from amux.app_api_origin_checks q where q.environment_id=p_environment
   and q.status='passed' and q.binding-'bindingRevision'=
     amux.app_api_origin_binding(p_app,p_environment,p_gateway)-'bindingRevision')
$$;
revoke all on function amux.app_api_origin_passed(uuid,uuid,uuid) from public,anon,authenticated,service_role;

create function amux.app_api_origin_acceptance(p_app uuid,p_environment uuid,p_user uuid,p_action text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid; snapshot jsonb; q amux.app_api_origin_checks;
begin
 if p_action is null or p_action not in ('status','recheck') then raise exception 'invalid_action' using errcode='PT422'; end if;
 perform amux.lock_environment_snapshots(array[p_app],array[p_environment]);
 select x.id into actor from amux.apps a join amux.actors x on x.team_id=a.team_id
   where a.id=p_app and x.user_id=p_user and x.actor_type='member';
 if actor is null then raise exception 'app_api_forbidden' using errcode='PT403'; end if;
 snapshot:=amux.read_environment_snapshot(actor,p_app,p_environment);
 if amux.app_api_environment_admin(actor,snapshot) is not true then
   raise exception 'app_api_forbidden' using errcode='PT403'; end if;
 if p_action='recheck' then
   if (snapshot @> '{"lifecycle":"active","frozen":false,"protected":false}') is not true
     then raise exception 'app_api_context_conflict' using errcode='PT409'; end if;
   update amux.app_api_origin_checks set status='pending',due_at=clock_timestamp(),binding=null,
     checked_at=null,failure=null,lease=null,lease_until=null,gateway=null
     where environment_id=p_environment and (lease is null or lease_until<=clock_timestamp());
 end if;
 select * into q from amux.app_api_origin_checks where environment_id=p_environment;
 if not found then return null; end if;
 if q.binding is not null and q.binding-'bindingRevision' is distinct from
    amux.app_api_origin_binding(p_app,p_environment,q.gateway)-'bindingRevision' then
   return jsonb_build_object('status','pending','checkedAt',null,'failure',null);
 end if;
 return jsonb_build_object('status',q.status,'checkedAt',q.checked_at,'failure',q.failure);
end $$;
revoke all on function amux.app_api_origin_next(uuid,integer),amux.app_api_origin_current(uuid,uuid),
 amux.app_api_origin_finish(uuid,uuid,text,text),amux.app_api_origin_acceptance(uuid,uuid,uuid,text)
 from public,anon,authenticated;
grant execute on function amux.app_api_origin_next(uuid,integer),amux.app_api_origin_current(uuid,uuid),
 amux.app_api_origin_finish(uuid,uuid,text,text),amux.app_api_origin_acceptance(uuid,uuid,uuid,text) to service_role;

-- Guard the publication INSERT, including direct legacy confirmation calls.
-- An unchanged operation list may still receive documentation corrections.
create or replace function amux.app_api_origin_publication() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare d amux.app_api_origin_documents;
begin
 select * into d from amux.app_api_origin_documents where document_id=new.document_id;
 if not found then
   if exists(select from amux.app_secrets where app_id=new.app_id and kind='app_api_origin_key') then
     raise exception 'app_api_context_conflict' using errcode='PT409';
   end if;
   return new;
 end if;
 if d.publish_xid is distinct from pg_current_xact_id() then
   raise exception 'app_api_context_conflict' using errcode='PT409'; end if;
 if (not exists(select from amux.app_api_origin_documents x join amux.app_api_document_publications p using(app_id,document_id)
       where x.app_environment_id=d.app_environment_id)
   or exists(select operation_id from amux.app_api_operation_versions where document_id=d.document_id
     except select v.operation_id from amux.app_api_origin_documents x
       join amux.app_api_document_publications p using(app_id,document_id)
       join amux.app_api_operation_versions v using(app_id,document_id) where x.app_environment_id=d.app_environment_id))
   and not exists(select from amux.app_api_scoped_placements p where p.app_environment_id=d.app_environment_id
     and amux.app_api_origin_passed(d.app_id,d.app_environment_id,p.gateway_environment_id))
 then raise exception 'app_api_origin_not_passed' using errcode='PT409'; end if;
 return new;
end $$;

-- AFTER INSERT excludes ON CONFLICT replay. The APIG grant RPC already
-- holds both environment locks. Never gate a withdrawal on provider health.
create function amux.app_api_origin_grant() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare app uuid;
begin
 select app_id into app from amux.app_secrets where app_environment_id=new.target_environment_id and kind='app_api_origin_key';
 if found and not amux.app_api_origin_passed(app,new.target_environment_id,new.gateway_environment_id)
 then raise exception 'app_api_origin_not_passed' using errcode='PT409'; end if;
 return new;
end $$;
revoke all on function amux.app_api_origin_grant() from public,anon,authenticated,service_role;
create trigger origin_grant after insert on amux.app_api_apig_rules for each row execute function amux.app_api_origin_grant();

-- Only the first Trigger exemption is a write. Ordinary probes do not
-- fence deployment. A lost reply keeps the interlock until lease expiry.
create function amux.app_api_origin_writing(p_environment uuid,p_lease uuid)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
begin
 if not amux.app_api_origin_current(p_environment,p_lease) then return false; end if;
 update amux.app_api_origin_checks set writing_until=lease_until
   where environment_id=p_environment and lease=p_lease and writing_until is null
     and lease_until>clock_timestamp()+interval '15 seconds';
 return found;
end $$;
create function amux.app_api_origin_written(p_environment uuid,p_lease uuid)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
begin
 if not amux.app_api_origin_current(p_environment,p_lease) then return false; end if;
 update amux.app_api_origin_checks set writing_until=null
   where environment_id=p_environment and lease=p_lease and writing_until>clock_timestamp();
 return found;
end $$;
revoke all on function amux.app_api_origin_writing(uuid,uuid),amux.app_api_origin_written(uuid,uuid)
 from public,anon,authenticated;
grant execute on function amux.app_api_origin_writing(uuid,uuid),amux.app_api_origin_written(uuid,uuid) to service_role;

create function amux.app_api_origin_write_fence() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select from amux.app_api_origin_checks where environment_id=new.environment_id and writing_until>clock_timestamp())
 then raise exception 'app_api_origin_check_running' using errcode='PT409'; end if;
 return new;
end $$;
revoke all on function amux.app_api_origin_write_fence() from public,anon,authenticated,service_role;
create trigger origin_write_fence before insert on amux.app_environment_operations
 for each row when (new.kind in ('deploy','undeploy')) execute function amux.app_api_origin_write_fence();
