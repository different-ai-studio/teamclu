begin;

select plan(7);

select * from skip('Studio grants require the Hangzhou platform fixture', 7)
where current_database() <> 'teamclu_platform';

select ok(
  has_schema_privilege('teamclu_studio_reader', 'net', 'USAGE')
    and not has_schema_privilege('teamclu_studio_reader', 'net', 'CREATE'),
  'Studio resolves net metadata with no schema CREATE privilege'
) where current_database() = 'teamclu_platform';

select ok(
  has_schema_privilege('teamclu_studio_reader', 'storage', 'USAGE')
    and has_column_privilege('teamclu_studio_reader', to_regclass('storage.buckets'), 'id', 'SELECT')
    and has_column_privilege('teamclu_studio_reader', to_regclass('storage.buckets'), 'name', 'SELECT')
    and has_column_privilege('teamclu_studio_reader', to_regclass('storage.buckets'), 'public', 'SELECT')
    and not has_table_privilege('teamclu_studio_reader', to_regclass('storage.buckets'), 'SELECT'),
  'Studio can read exactly the bucket columns used by the advisor'
) where current_database() = 'teamclu_platform';

select ok(
  exists (
    select 1
    from pg_policy
    where polrelid = to_regclass('storage.buckets')
      and polname = 'studio_reader_public_buckets'
      and polcmd = 'r'
      and polroles = array[to_regrole('teamclu_studio_reader')::oid]
      and pg_get_expr(polqual, polrelid) = 'public'
      and polwithcheck is null
  ),
  'The bucket policy authorizes Studio to select public buckets'
) where current_database() = 'teamclu_platform';

select ok(
  not has_any_column_privilege('teamclu_studio_reader', to_regclass('storage.objects'), 'SELECT')
    and not has_table_privilege('teamclu_studio_reader', to_regclass('storage.buckets'), 'INSERT, UPDATE, DELETE, TRUNCATE'),
  'Studio receives no object data or bucket write privileges'
) where current_database() = 'teamclu_platform';

select ok(
  has_schema_privilege('teamclu_studio_reader', '_selfhost', 'USAGE')
    and has_column_privilege('teamclu_studio_reader', to_regclass('_selfhost.schema_migrations'), 'filename', 'SELECT')
    and has_column_privilege('teamclu_studio_reader', to_regclass('_selfhost.schema_migrations'), 'applied_at', 'SELECT'),
  'Studio can read the two columns of the TeamClu migration ledger'
) where current_database() = 'teamclu_platform';

select ok(
  not has_table_privilege('teamclu_studio_reader', to_regclass('_selfhost.schema_migrations'), 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
    and not has_any_column_privilege('teamclu_studio_reader', to_regclass('_selfhost.schema_migrations'), 'INSERT, UPDATE'),
  'The migration ledger permits no table-level read or write'
) where current_database() = 'teamclu_platform';

select ok(
  not has_schema_privilege('teamclu_studio_reader', 'storage', 'CREATE')
    and not has_schema_privilege('teamclu_studio_reader', '_selfhost', 'CREATE'),
  'Studio cannot create objects in storage or the migration ledger schema'
) where current_database() = 'teamclu_platform';

select * from finish();
rollback;
