-- Only a trusted, pre-merge review can re-open an approval. Keep the failed
-- assignment intact. A new assignment still goes through issue/verify/claim.
alter table amux.app_change_executions add column merge_authorized_at timestamptz;

create function amux.promotion_review_retryable(r amux.app_change_requests)
returns boolean language sql set search_path=pg_catalog as $$
 select r.kind='promotion' and r.decision='approve' and r.decided_by<>r.actor_id
   and r.decided_at is not null and r.expires_at>clock_timestamp()
   and r.digest=encode(sha256(convert_to(jsonb_build_array(r.app_id,r.environment_id,r.release_id,
       r.actor_id,r.snapshot,r.markdown)::text,'UTF8')),'hex')
   and r.target_sha is not null and r.forge_proof->>'state' in ('open','contained')
   and r.forge_proof->'mergeSha'='null'::jsonb
   and r.forge_proof-array['prNumber','state','mergeSha']=jsonb_build_object(
       'requestId',r.id,'repositoryId',r.snapshot->'repositoryId','sourceBranch',r.snapshot->'sourceBranch',
       'sourceSha',r.snapshot->'commitSha','targetBranch',r.snapshot->'targetBranch','targetSha',r.target_sha,
       'expectedTreeSha',r.snapshot->'treeSha')
   and exists(select from amux.app_release_references
       where release_id=r.release_id and reference_id=r.id and kind='approval')
   and exists(select from amux.app_environments s where s.id=r.source_environment_id and s.app_id=r.app_id
       and s.lifecycle='active' and not s.frozen and s.branch=r.snapshot->>'sourceBranch'
       and s.binding_revision::text=r.snapshot->>'sourceBindingRevision'
       and amux.effective_environment_role(r.actor_id,r.app_id,s.id) in ('write','admin'))
   and exists(select from amux.app_environments e
       join (select * from amux.app_change_policies where environment_id=r.environment_id
             order by revision desc limit 1) p on p.environment_id=e.id
       where e.app_id=r.app_id and e.lifecycle='active' and not e.frozen and e.protected
         and p.mode='approval_required' and r.source_environment_id=any(p.sources)
         and amux.effective_environment_role(r.decided_by,r.app_id,e.id)='admin'
         and (r.snapshot->>'bindingRevision',r.snapshot->>'generation',r.snapshot->>'targetDeploymentId',
              r.snapshot->>'configRef',r.snapshot->>'policyRevision',r.snapshot->>'mode',r.snapshot->>'targetBranch')
             is not distinct from (e.binding_revision::text,e.generation::text,e.current_deployment_id::text,
              e.desired_config_ref,p.revision::text,p.mode,e.branch))
   and amux.promotion_target_ready(r.app_id,r.environment_id)
   and not exists(select from amux.app_environment_operations o
       where o.environment_id=r.environment_id and (o.finished_at is null or o.snapshot->>'promotionId'=r.id::text))
   -- Old review receipts predate merge_authorized_at. The service recorded
   -- hold after authorizing a merge. Require an unbroken history with no
   -- other outcome, write evidence, live assignment or missing identity.
   and (select max(x.attempt)=count(*) and not (array_agg(x.identity_only order by x.attempt desc))[1]
       and bool_and(x.ended_at is not null and x.ended_at>=x.started_at and x.generation=x.attempt
         and x.agent_id is not null and x.agent_user_id is not null and x.session_id is not null
         and nullif(x.device_id,'') is not null and nullif(x.host_generation_id,'') is not null
         and exists(select from amux.change_member(r.app_id,x.user_id,null) m
                    where m.actor=r.decided_by and m.level<>'none')
         and x.merge_authorized_at is null and x.merge_receipt is null and cardinality(x.receipt_ids)=0
         and not exists(select from amux.app_environment_deployments where id=x.id)
         and not exists(select from amux.app_environment_operations where attempt_id=x.id)
         and case when x.identity_only then
               (x.error_code is null and x.ended_at>=x.expires_at) or coalesce(x.error_code in ('revoked','replaced'),false)
             else x.error_code is not distinct from 'review' end)
       from amux.app_change_executions x where x.request_id=r.id)
$$;
revoke all on function amux.promotion_review_retryable(amux.app_change_requests) from public,anon,authenticated,service_role;

-- Patch only the reviewed C2 body. Preserve the existing OID, owner,
-- SECURITY DEFINER settings and ACL. Drift must abort the whole migration.
do $install$
declare
  sig constant regprocedure:='amux.app_promotion_execution(text,jsonb)'::regprocedure;
  original pg_proc;
  body text;
begin
  select * into strict original from pg_proc where oid=sig;
  if original.proowner<>current_user::regrole or not original.prosecdef
    or row_security_active('amux.app_change_requests') or row_security_active('amux.app_change_executions')
    or encode(sha256(convert_to(original.prosrc,'UTF8')),'hex')<>'a8acbe3072ebee373a474baf724a879a9a89d9373193346a6741724e0f0abc4f'
    then raise exception 'unexpected_promotion_execution_baseline'; end if;

  body:=replace(original.prosrc,$old$    return '{"allowed":true}'::jsonb;$old$,
$new$    update amux.app_change_executions set merge_authorized_at=clock_timestamp()
      where id=xid and merge_authorized_at is null;
    if not found then raise exception 'execution_conflict' using errcode='PT409'; end if;
    return '{"allowed":true}'::jsonb;$new$);
  body:=replace(body,$old$  -- A provider write is impossible$old$,
$new$  if p_action='review' and (x.merge_authorized_at is not null or x.merge_receipt is not null) then
    p_action:='hold';
  end if;
  -- A provider write is impossible$new$);
  body:=replace(body,$old$then 'released' else 'incomplete' end$old$,
$new$then 'released'
    when p_action='review' and amux.promotion_review_retryable(r) then 'ready' else 'incomplete' end$new$);
  execute replace(pg_get_functiondef(sig),original.prosrc,body);
  if not exists(select from pg_proc where oid=sig and proowner=original.proowner
       and proacl is not distinct from original.proacl and prosecdef and proconfig=original.proconfig
       and encode(sha256(convert_to(prosrc,'UTF8')),'hex')='794f3b3902221b50f707ef4e0be5cb78ee009be8f4bf2d9c10e2cc1fae10a6e8')
    then raise exception 'unexpected_promotion_execution_patch'; end if;
end $install$;

-- No grants, session creation, merge or deployment during upgrade. A running
-- pre-upgrade writer has no durable authorization marker and must drain first.
do $resume$
begin
  if exists(select from amux.app_change_requests where state='running') then
    raise exception 'promotion_execution_in_progress';
  end if;
  update amux.app_change_requests r set state='ready'
    where r.state='incomplete' and amux.promotion_review_retryable(r);
end $resume$;
