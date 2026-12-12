import type postgres from "postgres";
import { WORKBENCH_TYPES } from "./app-data-sql-select.js";

/** Required properties of a PostgreSQL reader login (r = pg_roles row). */
export function workbenchRolePredicate(tx: postgres.TransactionSql) {
  return tx`r.rolcanlogin and not r.rolsuper and not r.rolinherit and not r.rolcreatedb and not r.rolcreaterole
    and not r.rolreplication and not r.rolbypassrls and r.rolconnlimit between 1 and 2
    and not exists (select from pg_auth_members m where m.member = r.oid)`;
}

/** Catalog restrictions shared by reader grants and the per-query table guard. Aliases: c = relation, n = schema. */
export function workbenchTablePredicate(tx: postgres.TransactionSql) {
  const typeOids = tx.json([...WORKBENCH_TYPES.keys()]);
  return tx`left(c.relname::text, 9) <> '_teamclu_' and c.relkind = 'r' and c.relpersistence in ('p', 'u') and not c.relispartition
      and not c.relrowsecurity and not c.relhasrules
      and c.relam = (select oid from pg_am where amname = 'heap')
      and not exists (
        select 1 from pg_attribute a left join pg_collation co on co.oid = a.attcollation
        where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
          and (a.atttypid not in (select v::oid from jsonb_array_elements_text(${typeOids}) v) or
            (co.oid is not null and co.collnamespace <> 'pg_catalog'::regnamespace))
      )
      and not exists (
        select 1 from pg_index i join pg_class ic on ic.oid = i.indexrelid
        where i.indrelid = c.oid and (
          i.indexprs is not null or i.indpred is not null
          or not exists (select 1 from pg_am am where am.oid = ic.relam and am.oid < 16384)
          or exists (
            select 1 from pg_opclass oc where oc.oid = any(i.indclass) and oc.oid >= 16384
          ) or exists (
            select 1 from pg_collation co where co.oid = any(i.indcollation) and co.collnamespace <> 'pg_catalog'::regnamespace
          )
        )
      )
      and not exists (select 1 from pg_statistic_ext s where s.stxrelid = c.oid and s.stxexprs is not null)`;
}
