\i fixtures/app_api_1b.sql
\set writer '00000000-0000-0010-0000-000000000202'
insert into amux.app_grants(app_id,principal_user_id,level) values(:'b',:'writer','write');
create function pg_temp.catalog(action text, input jsonb default '{}', writer boolean default false)
returns jsonb language sql as $$
 select amux.app_api_catalog(
  case when writer then '00000000-0000-0010-0000-000000000202' else '00000000-0000-0010-0000-000000000201' end::uuid,
  action,'00000000-0000-0010-0000-000000000001',
  case when action not in ('list','detail') then '00000000-0000-0010-0000-000000000012'::uuid end,
  input || '{"gatewayEnvironmentId":"00000000-0000-0010-0000-000000000101"}');
$$;
create function pg_temp.draft(v integer, k text) returns jsonb language sql as $$
 select jsonb_build_object('expectedVersion',v,'idempotencyKey',k,'digest',repeat('a',64),'operations',
  jsonb_agg(jsonb_build_object('method','GET','path','/internal/api/v1/'||p,'summary',p,'tags',array['widget'],
    'structureHash',repeat('b',64),'contentHash',repeat('c',64),'responses','{}'::jsonb) order by p))
 from unnest(array['items','stats']) p;
$$;
create function pg_temp.publish(d jsonb) returns jsonb language sql as $$
 select jsonb_build_object('documentId',d->'documentId','digest',d->'digest','expectedVersion',d->'version',
  'confirmTeamVisibility',true,'compatibilityPolicy','additive','migrationNotes','No migration',
  'idempotencyKey','publish-'||(d->>'version'));
$$;
