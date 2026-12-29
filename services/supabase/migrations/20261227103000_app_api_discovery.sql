-- Only the newest publication of each currently linked App is discoverable.
-- A cursor carries no authority: bind it to a team and filters, then authorize
-- each request independently, even when resuming an old page.
create function amux.app_api_catalog_discover(
 p_caller_user_id uuid,p_action text,p_team_id uuid,p_input jsonb)
returns jsonb language plpgsql set search_path=pg_catalog,amux as $$
declare
 page_size integer:=coalesce((p_input->>'limit')::integer,20);
 after_id uuid; filter_hash text; items jsonb; next_cursor text;
begin
 perform 1 from amux.actors x join amux.members m on m.id=x.id
  where x.team_id=p_team_id and x.user_id=p_caller_user_id and x.actor_type='member' and m.status='active' for share;
 if not found then raise exception using errcode='PT403',message='app_api_forbidden'; end if;
 if page_size not between 1 and 100 then
  raise exception using errcode='PT422',message='app_api_invalid_input';
 end if;
 filter_hash:=encode(sha256(convert_to(jsonb_build_array(p_team_id,p_input-'cursor'-'limit')::text,'UTF8')),'hex');
 if p_input->>'cursor' is not null then
  if p_input->>'cursor' !~ ('^'||filter_hash||'[0-9a-f]{32}$') then
   raise exception using errcode='PT422',message='app_api_invalid_cursor';
  end if;
  after_id:=right(p_input->>'cursor',32)::uuid;
 end if;

 with matches as (
  select o.id,jsonb_build_object('id',o.id,'appId',a.id,'appName',a.name,
   'method',o.method,'path',o.path,'version',d.version,
   'deploymentState',case when d.deployment_id is null then 'unknown'
    when d.deployment_id=a.deploy_attempt_id and a.fc_status='live'
     and a.deploy_token is null and a.undeploy_operation is null then 'current' else 'stale' end)
   || case when p_action='detail' then v.spec else v.spec-'description'-'parameters'-'requestBody'-'responses' end as item
  from amux.apps a join amux.teams t on t.id=a.team_id and t.oid=a.org_id
  join lateral (
   select p.document_id from amux.app_api_document_publications p
    where p.app_id=a.id order by p.version desc limit 1
  ) pub on true
  join amux.app_api_documents d on d.id=pub.document_id and d.team_id=t.id
  join amux.app_api_operation_versions v on v.document_id=d.id
  join amux.app_api_operations o on o.id=v.operation_id and o.retired_at is null
  where a.team_id=p_team_id and exists(select from amux.app_links l where l.team_id=t.id and l.app_id=a.id)
   and (after_id is null or o.id>after_id)
   and (p_action='list' or o.id=(p_input->>'operationId')::uuid)
   and (p_input->>'appId' is null or a.id=(p_input->>'appId')::uuid)
   and (p_input->>'method' is null or o.method=p_input->>'method')
   and (p_input->>'path' is null or strpos(o.path,p_input->>'path')>0)
   and (p_input->>'q' is null or strpos(lower(concat_ws(' ',a.name,o.method,o.path,v.spec->>'operationId',
     v.spec->>'summary',v.spec->>'description',v.spec->>'tags')),lower(p_input->>'q'))>0)
  order by o.id limit page_size+1
 )
 select coalesce(jsonb_agg(item order by id),'[]'::jsonb) into items from matches;
 if p_action='detail' then
  if jsonb_array_length(items)=0 then raise exception using errcode='PT404',message='app_api_not_found'; end if;
  return items->0;
 end if;
 if jsonb_array_length(items)>page_size then
  items:=items-page_size;
  next_cursor:=filter_hash||replace(items->-1->>'id','-','');
 end if;
 return jsonb_build_object('items',items,'nextCursor',next_cursor);
end $$;
revoke all on function amux.app_api_catalog_discover(uuid,text,uuid,jsonb) from public,anon,authenticated,service_role;

create function amux.app_api_catalog(
 p_caller_user_id uuid,p_action text,p_team_id uuid,p_app_id uuid,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog,amux as $$
begin
 if jsonb_typeof(p_input) is distinct from 'object' then
  raise exception using errcode='PT422',message='app_api_invalid_input';
 end if;
 if p_action in ('list','detail') then
  return amux.app_api_catalog_discover(p_caller_user_id,p_action,p_team_id,p_input);
 elsif p_action in ('validate','draft','diff','publish') then
  return amux.app_api_catalog_provider(p_caller_user_id,p_action,p_team_id,p_app_id,p_input);
 end if;
 raise exception using errcode='PT422',message='app_api_invalid_input';
exception when invalid_text_representation or numeric_value_out_of_range or check_violation or not_null_violation then
 raise exception using errcode='PT422',message='app_api_invalid_input';
end $$;
revoke all on function amux.app_api_catalog(uuid,text,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function amux.app_api_catalog(uuid,text,uuid,uuid,jsonb) to service_role;
