-- Run after B1.API and the additive C2 migrations, as the original B1 owner.
-- Only change pinned PG17 definitions. Preserve owner, ACL and gateway checks.
do $install$
declare
  op regprocedure:='amux.environment_operation(uuid,uuid,uuid,text,jsonb)';
  fence regprocedure:='amux.assert_environment_fence(uuid,uuid,uuid,bigint)';
  a text:=pg_get_functiondef(op);
  b text:=pg_get_functiondef(fence);
begin
  perform pg_catalog.pg_advisory_xact_lock(op::oid::bigint);
  if exists(select from pg_proc where oid in (op,fence) and proowner<>current_user::regrole)
    or not has_function_privilege(current_user,'amux.promotion_permitted(uuid,uuid,uuid,uuid)','execute')
    or not has_function_privilege(current_user,'amux.direct_write_allowed(uuid,uuid)','execute')
    then raise exception 'promotion_owner_precheck' using errcode='42501'; end if;
  if md5(a)<>'7880aecd7635176b8381a60c68bcab7c' or md5(b)<>'a32635ab00efbddaaa4e963d57137681'
    then raise exception 'b1_definition_mismatch' using errcode='55000'; end if;

  -- Never extend the general read gate. Other RPCs use it to authorize
  -- adoption, rollback and GC. A writer may resume only its own deployment.
  a:=replace(a,'actor uuid; s jsonb;', 'actor uuid; s jsonb; direct_writer boolean; promoted boolean;');
  a:=replace(a,$old$  if not coalesce(s->>'effectiveRole'='admin' or p_action='runtime' or$old$,
    $new$  direct_writer:=s->>'effectiveRole'='write' and amux.direct_write_allowed(p_app,p_environment);
  promoted:=p_action in ('begin','upload','uploaded','claim','assert','finish','buildFailed')
    and amux.promotion_permitted(p_app,p_environment,actor,(p_input->>'attemptId')::uuid);
  if not coalesce(s->>'effectiveRole'='admin' or p_action='runtime' or
      (direct_writer and ((p_action='begin' and op_kind='deploy') or p_action in
        ('deployRead','assert','upload','uploaded','building','cancel','rejectUpload','buildFailed','claim','finish','replay'))) or$new$);
  a:=replace(a,$old$if (s->>'protected')::boolean and p_action not in$old$,
               $new$if (s->>'protected')::boolean and not promoted and p_action not in$new$);
  a:=replace(a,$old$  if p_action in ('read','runtime') then$old$,
    $new$  if p_action='deployRead' then
    if direct_writer and o.id is not null and (o.kind<>'deploy' or o.actor_id<>actor)
      then raise exception 'forbidden' using errcode='PT403'; end if;
    p_action:='read';
  end if;
  if o.snapshot ? 'promotionId' and not promoted and p_action not in ('runtime','list','put','delete')
    and not (p_action='read' and amux.promotion_permitted(p_app,p_environment,actor,o.attempt_id))
    then raise exception 'promotion_required' using errcode='PT409'; end if;
  if p_action in ('read','runtime') then$new$);
  b:=replace(b,$old$or s->>'effectiveRole' is distinct from 'admin' or s->>'lifecycle'<>'active' or (s->>'frozen')::boolean
    or (s->>'protected')::boolean$old$,
    $new$or not coalesce(s->>'effectiveRole'='admin' or
      (o.kind='deploy' and s->>'effectiveRole'='write' and amux.direct_write_allowed(p_app,p_environment)),false)
    or s->>'lifecycle'<>'active' or (s->>'frozen')::boolean
    or (((s->>'protected')::boolean or o.snapshot ? 'promotionId') and
      not amux.promotion_permitted(p_app,p_environment,o.actor_id,o.attempt_id))$new$);
  if position('promotion_required' in a)=0 or position('amux.promotion_permitted(' in b)=0
    then raise exception 'promotion_definition_mismatch' using errcode='55000'; end if;
  execute a;
  execute b;
end $install$;
