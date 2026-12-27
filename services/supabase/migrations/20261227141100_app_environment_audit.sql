-- A single MVCC read of actual rows, independent of the legacy inventory.
-- Task 12 must recompute targetRevision while holding the relevant locks.
create function amux.app_environment_audit(p_app_id uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog set timezone='UTC' as $$
with target as (
  select a.id, a.default_environment_id, a.default_work_environment_id, a.multi_environment_enabled_at,
    a.function_naming_mode, to_jsonb(m) as migration, to_jsonb(e) as environment,
    (select count(*) from amux.app_environments where app_id=a.id) as n,
    array(select to_jsonb(b) from amux.app_environment_bindings b where b.environment_id=e.id order by b.id) as bindings,
    array(select to_jsonb(d) from amux.app_environment_deployments d where d.environment_id=e.id order by d.id) as deployments
  from amux.apps a left join amux.app_environment_migrations m on m.app_id=a.id
    left join amux.app_environments e on e.id=m.initial_environment_id and e.app_id=a.id where a.id=$1
), facts as (
  select t.*, migration->'checkpoint' as cp from target t
)
select jsonb_build_object(
  'appId',id,'initialId',migration->'initial_environment_id','count',n,
  'defaultId',default_environment_id,'workId',default_work_environment_id,
  'multi',multi_environment_enabled_at is not null,'mode',function_naming_mode,
  'phase',migration->'phase','cutover',migration->'cutover_generation','revision',migration->'source_revision',
  'code',environment->'code','lifecycle',environment->'lifecycle','branch',environment->'branch',
  'generation',environment->'generation','bindingRevision',environment->'binding_revision',
  'current',cp->'current','deployed',cp->'deployed','historicalId',cp->'historicalId','recovery',cp->'recovery',
  'servingId',(select d->'source_ref' from unnest(deployments) d where d->'id'=environment->'current_deployment_id'),
  'attemptId',(select d->'source_ref' from unnest(deployments) d where d->'id'=environment->'latest_attempt_id'),
  'configValid',environment->>'desired_config_ref'=encode(sha256(convert_to((cp->'current')::text,'UTF8')),'hex')
    and not exists(select from unnest(deployments) d where d->>'source_ref'=cp->>'historicalId'
      and d->>'config_ref' is distinct from case when jsonb_typeof(cp->'deployed')='object'
        then encode(sha256(convert_to((cp->'deployed')::text,'UTF8')),'hex') end),
  'bindings',array(select jsonb_build_object(
    'kind',b->'purpose','account',b->'account_id','region',b->'region','id',b->'external_id',
    'locator',b->'resource_locator','prefix',b->'subpath','profile',b->'infra_profile','exclusive',b->'is_exclusive',
    'manager',b->'manager','generation',b->'generation','hasCredential',b->>'credential_ref' is not null,'evidence',b->'evidence')
    from unnest(bindings) b),
  'deployments',array(select jsonb_build_object(
    'id',d->'source_ref','status',d->'status','git',d->'git_sha','artifact',d->'artifact_digest',
    'recoverable',d->'recoverable','generation',d->'generation','verified',d->>'verified_at' is not null,
    'scoped',d->>'id'=amux.shadow_deployment_id($1,d->>'source_ref')::text
      and d->>'idempotency_key'='shadow:'||(d->>'source_ref'))
    from unnest(deployments) d),
  'targetRevision',encode(sha256(convert_to(to_jsonb(f)::text,'UTF8')),'hex')
) from facts f
$$;
revoke all on function amux.app_environment_audit(uuid) from public,anon,authenticated;
grant execute on function amux.app_environment_audit(uuid) to service_role;
