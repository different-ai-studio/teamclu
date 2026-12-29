create function pg_temp.stage_start(p_app uuid,p_attempt uuid,p_token text)
returns uuid language plpgsql as $$
declare operation uuid;
begin
 update amux.apps set fc_status='awaiting_build',deploy_attempt_id=p_attempt,deploy_token=p_token where id=p_app;
 operation := (amux.begin_app_lifecycle(p_app,'deploy',p_token)->>'id')::uuid;
 update amux.apps set fc_status='deploying' where id=p_app;
 update amux.app_lifecycle_operations set in_flight=true,
  snapshot=snapshot||jsonb_build_object('archiveAttemptId',p_attempt) where id=operation;
 return operation;
end $$;
create temporary table receipt_test_attempts(label text primary key, operation uuid, attempt uuid, token text);
insert into receipt_test_attempts
 select 'a-first',pg_temp.stage_start('00000000-0000-0010-0000-000000000011','00000000-0000-0010-0000-000000000301','first-token'),
 '00000000-0000-0010-0000-000000000301','first-token';
insert into receipt_test_attempts
 select 'b-key',pg_temp.stage_start('00000000-0000-0010-0000-000000000012','00000000-0000-0010-0000-000000000302','key-token'),
 '00000000-0000-0010-0000-000000000302','key-token';

create function pg_temp.stage_finish(p_label text,p_role text default 'a',p_bad text default '',
 p_user uuid default '00000000-0000-0010-0000-000000000202')
returns jsonb language sql as $$
 select amux.app_api_stage_one_finalize_deploy(
  case when p_bad='environment' then '00000000-0000-0010-0000-000000000102'::uuid else '00000000-0000-0010-0000-000000000101' end,
  case when p_role='a' then '00000000-0000-0010-0000-000000000011'::uuid else '00000000-0000-0010-0000-000000000012' end,
  p_user, t.operation, t.token, 'receipt-'||p_role,
  case when p_bad='attempt' then gen_random_uuid() else t.attempt end,
  case when p_role='a' then 'sha256:'||repeat('a',64) else repeat('b',40) end,
  case when p_role='a' then (select jsonb_build_object('id',c.id,'revision',c.credential_revision,
    'ciphertextHash',encode(sha256(convert_to(case when p_bad='secret' then 'mismatch' else 'synthetic ciphertext' end,'UTF8')),'hex'))
    from amux.app_api_callers c where c.app_id='00000000-0000-0010-0000-000000000011') end,
  case when p_role='b' then (select jsonb_build_object('keyId',k.key_id,'revision',k.revision,
    'pemHash',encode(sha256(convert_to(case when p_bad='key' then 'mismatch' else k.public_key_pem end,'UTF8')),'hex'),
    'thumbprint',repeat('w',43)) from amux.app_api_signing_keys k where k.app_id='00000000-0000-0010-0000-000000000012') end,
  case when p_bad <> 'evidence' then jsonb_build_object('functionId','provider-'||p_role,'deployMarker',md5(t.label),
    'artifactKind','fc-zip-checksum','artifactIdentity','1234567890') end,
  jsonb_build_object('fc_endpoint','https://fixture.invalid','runtime','node','uses_app_code_domain',false,'start_spec','{}'::jsonb,
    'env_deployed_at',now(),'deployed_revision',case when p_role='a' then 'sha256:'||repeat('a',64) else repeat('b',40) end,
    'git_commit_sha',case when p_bad='spoof_git' then repeat('x',40) when p_role='b' then repeat('b',40) end,
    'deployed_auth_mode','none','deployed_type','static_web')
 )
 from receipt_test_attempts t where t.label=p_label;
$$;

select pg_temp.stage_finish('a-first')->>'fc_status';
select pg_temp.stage_finish('b-key','b')->>'fc_status';
