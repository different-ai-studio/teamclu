-- Only auth edits invalidate a validated auth snapshot. Storage counters
-- share the projection but must not cause spurious auth conflicts.
alter table amux.app_environment_runtime add column auth_revision bigint not null default 0;

create or replace function amux.environment_service(p_user uuid,p_app uuid,p_environment uuid,p_level text,p_patch jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare a amux.apps; e amux.app_environments; lvl text; r jsonb; rev bigint; expected jsonb;
begin
 select * into a from amux.apps where id=p_app and multi_environment_enabled_at is not null for share;
 select * into e from amux.app_environments where id=p_environment and app_id=a.id and lifecycle='active' for update;
 select amux.effective_environment_role(x.id,a.id,e.id) into lvl from amux.actors x where x.team_id=a.team_id and x.user_id=p_user;
 if coalesce(lvl,'none')='none' then raise exception 'not_found' using errcode='PT404'; end if;
 if not coalesce(lvl='admin' or p_level='read' or (p_level='write' and lvl='write'),false)
   then raise exception 'forbidden' using errcode='PT403'; end if;
 if e.frozen or coalesce((select frozen from amux.app_environment_cutovers where app_id=a.id order by generation desc limit 1),false)
   or exists(select from amux.app_lifecycle_operations where app_id=a.id and status<>'succeeded')
   or exists(select from amux.app_environment_drains where app_id=a.id)
   or exists(select from amux.app_environment_operations where environment_id=e.id and kind='undeploy' and finished_at is null)
   then raise exception 'lifecycle_conflict' using errcode='55000'; end if;
 select projection,auth_revision into strict r,rev from amux.app_environment_runtime where environment_id=e.id for update;
 if p_patch is not null then
   if jsonb_typeof(p_patch)<>'object' then raise exception 'forbidden' using errcode='PT403'; end if;
   expected:=p_patch->'expected_auth_revision';
   p_patch:=p_patch-'expected_auth_revision';
   if p_patch-array['storage_bytes','storage_counted_at']<>'{}'::jsonb
      and (lvl<>'admin' or p_patch-array['storage_quota_bytes','auth_mode','auth_scope','auth_rules','auth_audience']<>'{}'::jsonb)
     then raise exception 'forbidden' using errcode='PT403'; end if;
   r:=r||p_patch;
   if p_patch ?| array['auth_mode','auth_scope','auth_rules','auth_audience'] then
     if e.protected or exists(select from amux.app_environment_operations where environment_id=e.id and finished_at is null)
       then raise exception 'lifecycle_conflict' using errcode='55000'; end if;
     if expected is distinct from to_jsonb(rev::text) then
       raise exception 'auth_revision_conflict' using errcode='PT409';
     end if;
     if r->>'auth_scope'='paths' and not coalesce(r->'auth_rules' @> '[{"auth":"required"}]'::jsonb,false) then
       raise exception 'required_auth_rule_missing' using errcode='22023';
     end if;
     rev:=rev+1;
     update amux.app_environments set session_version=session_version+1,binding_revision=binding_revision+1 where id=e.id;
   end if;
   update amux.app_environment_runtime set projection=r,auth_revision=rev where environment_id=e.id;
 end if;
 return jsonb_build_object('authRevision',rev::text,'level',lvl,'projection',r||jsonb_build_object('environment_code',e.code),
    'resources',amux.read_app_environment_resources(a.id,e.id));
end $$;
