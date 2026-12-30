begin;
select plan(4);
select has_column('amux', 'apps', 'artifact_verification', 'apps records the last published build check');
select is((select atttypid::regtype from pg_attribute where attrelid='amux.apps'::regclass and attname='artifact_verification' and not attisdropped), 'jsonb'::regtype, 'build check is structured evidence');
select has_column('amux', 'apps', 'deploy_attempt_id', 'apps retains a safe deploy correlation id');
select is((select atttypid::regtype from pg_attribute where attrelid='amux.apps'::regclass and attname='deploy_attempt_id' and not attisdropped), 'uuid'::regtype, 'deploy correlation id is a UUID');
select * from finish();
rollback;
