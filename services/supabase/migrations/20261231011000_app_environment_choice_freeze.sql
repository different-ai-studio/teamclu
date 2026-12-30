-- Frozen targets can still have an active lifecycle. Keep the two signals
-- independent in every management response that uses this projection.
create or replace function amux.environment_record(e amux.app_environments)
returns jsonb language sql immutable set search_path=pg_catalog as $$
 select jsonb_build_object('appEnvironmentId',e.id,'code',e.code,'name',e.name,'branch',e.branch,
   'bindingRevision',e.binding_revision::text,'lifecycle',e.lifecycle,'frozen',e.frozen)
$$;
