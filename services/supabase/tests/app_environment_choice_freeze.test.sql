begin;
select plan(2);
select is(amux.environment_record(jsonb_populate_record(null::amux.app_environments,
  '{"lifecycle":"active","frozen":true}'))->'frozen', 'true'::jsonb, 'active frozen choice is flagged');
select is(amux.environment_record(jsonb_populate_record(null::amux.app_environments,
  '{"lifecycle":"active","frozen":false}'))->'frozen', 'false'::jsonb, 'active unfrozen choice is selectable');
select * from finish();
rollback;
