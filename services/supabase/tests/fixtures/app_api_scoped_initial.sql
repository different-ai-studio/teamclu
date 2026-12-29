-- On upgraded databases the INSERT trigger has already bound both apps.
-- On a fresh database exercise the actual legacy -> A2 transition instead.
\i ../manual/app-secret-cutover-functions.psql
select enabled as scoped_enabled from amux.app_secret_mode where singleton \gset
\if :scoped_enabled
  select amux.initial_app_environment(:'a') ea, amux.initial_app_environment(:'b') eb \gset
  -- Auto-created environments start unbound. Match the main branch used by
  -- the fixture's SourcePin, without overwriting an existing binding.
  update amux.app_environments set branch='main'
    where id in (:'ea',:'eb') and branch is null;
  select is(pg_temp.cutover(true,pg_temp.secret_check_id()),'already_enabled','keep existing A2 cutover');
\else
  insert into amux.app_environments(app_id,name,branch) values(:'a',:'name_a','main') returning id ea \gset
  insert into amux.app_environments(app_id,name,branch) values(:'b',:'name_b','main') returning id eb \gset
  insert into amux.app_environment_migrations(app_id,initial_environment_id,phase,source_revision)
    select app_id,id,'active',amux.app_environment_source_revision(app_id)
    from amux.app_environments where id in (:'ea',:'eb');
  update amux.apps set default_environment_id=amux.initial_app_environment(id),
    default_work_environment_id=amux.initial_app_environment(id) where id in (:'a',:'b');
  update amux.app_environment_creation set enabled=true;
  select is(pg_temp.cutover(true,pg_temp.secret_check_id()),'enabled','enable scoped credentials');
\endif
select is((select count(*) from amux.apps where (id,default_environment_id) in
  ((:'a'::uuid,:'ea'::uuid),(:'b'::uuid,:'eb'::uuid))),2::bigint,'both initial environments are bound');
