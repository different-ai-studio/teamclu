begin;

select plan(4);

select has_table('amux', 'amuxc_document_trash', 'recycle bin table exists');
select has_function('amux', 'amuxc_restore_document_trash', 'restore RPC exists');
select has_function('amux', 'amuxc_purge_expired_document_trash', 'expiry purge RPC exists');

select ok(
  pg_get_functiondef('amux.amuxc_complete_delete(uuid,text,integer,uuid,text)'::regprocedure)
    like '%amuxc_document_trash%',
  'documents delete records a recycle-bin row'
);

select * from finish();
rollback;
