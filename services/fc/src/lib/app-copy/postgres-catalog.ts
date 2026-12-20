import type postgres from "postgres";
import { ApiError } from "../http-utils.js";
import { LEDGER_TABLE } from "../provisioning/app-migrations.js";
import { assertShareableCopyText } from "./git-snapshot.js";

type Tx = postgres.TransactionSql;
export const ident = (name: string) => '"' + name.replaceAll('"', '""') + '"';
export const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
export interface SchemaObject {
  kind: "enum" | "sequence" | "table" | "ownership" | "constraint" | "index" | "view";
  name: string;
  ddl: string;
}

export function unsupported(reason: string): never {
  throw new ApiError(422, "app_copy_schema_unsupported", `Unsupported database schema: ${reason}.`);
}

export async function inspectSchema(tx: Tx, schema: string): Promise<SchemaObject[]> {
  // Put only this schema on search_path. pg_catalog is searched implicitly first.
  // Deparsing then produces schema-relative expressions for internal dependencies.
  await tx`select set_config('search_path', ${ident(schema)}, true)`;

  const [inventory] = await tx<{ unsupported: boolean; external: boolean }[]>`
    with ns as (select oid from pg_namespace where nspname = ${schema}),
    ledger as (select c.oid, c.reltype from pg_class c join ns on c.relnamespace = ns.oid where c.relname = ${LEDGER_TABLE}),
    relations as (select c.* from pg_class c join ns on c.relnamespace = ns.oid
      where c.oid not in (select oid from ledger union select i.indexrelid from pg_index i join ledger l on l.oid = i.indrelid)),
    types as (select t.* from pg_type t join ns on t.typnamespace = ns.oid
      where t.oid not in (select reltype from ledger) and t.typelem not in (select reltype from ledger)),
    roots(classid, objid) as (
      select 'pg_class'::regclass, oid from relations
      union all select 'pg_type'::regclass, oid from types
      union all select 'pg_attrdef'::regclass, a.oid from pg_attrdef a join relations r on r.oid = a.adrelid
      union all select 'pg_constraint'::regclass, c.oid from pg_constraint c join relations r on r.oid = c.conrelid
      union all select 'pg_rewrite'::regclass, w.oid from pg_rewrite w join relations r on r.oid = w.ev_class
    )
    select (
      exists(select 1 from relations where relkind not in ('r','S','v','i') or relispartition
        or relpersistence <> 'p' or relrowsecurity or relforcerowsecurity
        or reloptions is not null or reltablespace <> 0 or reloftype <> 0
        or (relkind = 'r' and relam <> (select oid from pg_am where amname = 'heap')))
      or exists(select 1 from types where typcategory <> 'A' and typtype <> 'e'
        and not (typtype = 'c' and typrelid in (select oid from relations where relkind in ('r','v'))))
      or exists(select 1 from pg_proc p join ns on ns.oid = p.pronamespace)
      or exists(select 1 from pg_trigger t join relations r on r.oid = t.tgrelid where not t.tgisinternal)
      or exists(select 1 from pg_policy p join relations r on r.oid = p.polrelid)
      or exists(select 1 from pg_attribute a join relations r on r.oid = a.attrelid join pg_type t on t.oid = a.atttypid
        where r.relkind = 'r' and a.attnum > 0 and not a.attisdropped
        and (a.attoptions is not null or a.attstattarget is not null or a.attstorage <> t.typstorage or a.attcompression <> ''))
      or exists(select 1 from pg_rewrite w join relations r on r.oid = w.ev_class where w.rulename <> '_RETURN')
      or exists(select 1 from pg_inherits i join relations r on r.oid in (i.inhrelid, i.inhparent))
      or exists(select 1 from pg_statistic_ext s join ns on ns.oid = s.stxnamespace)
      or exists(select 1 from pg_collation c join ns on ns.oid = c.collnamespace)
      or exists(select 1 from pg_operator o join ns on ns.oid = o.oprnamespace)
      or exists(select 1 from pg_opclass o join ns on ns.oid = o.opcnamespace)
      or exists(select 1 from pg_opfamily o join ns on ns.oid = o.opfnamespace)
      or exists(select 1 from pg_extension e join ns on ns.oid = e.extnamespace)
      or exists(select 1 from pg_conversion c join ns on ns.oid = c.connamespace)
      or exists(select 1 from pg_ts_config c join ns on ns.oid = c.cfgnamespace)
      or exists(select 1 from pg_ts_dict d join ns on ns.oid = d.dictnamespace)
      or exists(select 1 from pg_ts_parser p join ns on ns.oid = p.prsnamespace)
      or exists(select 1 from pg_ts_template t join ns on ns.oid = t.tmplnamespace)
      or exists(select 1 from pg_index i join relations r on r.oid = i.indexrelid where not i.indisvalid)
    ) as unsupported, exists(
      select 1 from roots x join pg_depend d on (d.classid,d.objid) = (x.classid,x.objid)
      cross join lateral pg_identify_object(d.refclassid,d.refobjid,d.refobjsubid) ref
      where d.refobjid >= 16384 and d.refobjid <> (select oid from ns)
        and (ref.schema is distinct from ${schema} or ref.name = ${LEDGER_TABLE})
    ) as external`;
  if (inventory.unsupported) unsupported("object or permission semantics");
  if (inventory.external) unsupported("dependency outside the copied objects");

  const objects: SchemaObject[] = [];
  const append = (kind: SchemaObject["kind"], name: string, ddl: string) => {
    assertShareableCopyText(ddl);
    objects.push({kind, name, ddl});
  };
  const enums = await tx<{ name: string; labels: string[] }[]>`
    select t.typname as name, array_agg(e.enumlabel::text order by e.enumsortorder) as labels
    from pg_type t join pg_enum e on e.enumtypid = t.oid
    where t.typnamespace = to_regnamespace(${schema}) group by t.typname order by t.typname collate "C"`;
  for (const {name, labels} of enums) append("enum",name,`create type ${ident(name)} as enum (${labels.map(literal).join(", ")})`);

  const sequences = await tx<{
    name: string; options: string; dataType: string; ownerTable: string | null;
    ownerColumn: string | null; identity: boolean;
  }[]>`
    select c.relname as name, format_type(s.seqtypid,null) as "dataType",
      format('increment by %s minvalue %s maxvalue %s start with %s cache %s %s',
        s.seqincrement,s.seqmin,s.seqmax,s.seqstart,s.seqcache,
        case when s.seqcycle then 'cycle' else 'no cycle' end) as options,
      owned.relname as "ownerTable", a.attname as "ownerColumn", coalesce(d.deptype = 'i',false) as identity
    from pg_sequence s join pg_class c on c.oid = s.seqrelid
    left join pg_depend d on d.classid = 'pg_class'::regclass and d.objid = c.oid
      and d.deptype in ('a','i') and d.refclassid = 'pg_class'::regclass and d.refobjsubid > 0
    left join pg_class owned on owned.oid = d.refobjid
    left join pg_attribute a on a.attrelid = owned.oid and a.attnum = d.refobjsubid
    where c.relnamespace = to_regnamespace(${schema}) order by c.relname collate "C"`;
  for (const s of sequences) if (!s.identity) append("sequence",s.name,`create sequence ${ident(s.name)} as ${s.dataType} ${s.options}`);

  const tables = await tx<{ name: string }[]>`
    select relname as name from pg_class where relnamespace = to_regnamespace(${schema}) and relkind = 'r'
    and relname <> ${LEDGER_TABLE} order by relname collate "C"`;
  const columns = await tx<{ table: string; name: string; dataType: string; required: boolean;
      identity: string; generated: string; expression: string | null; collation: string | null; dimensions: number }[]>`
    select c.relname as "table", a.attname as name, format_type(a.atttypid,a.atttypmod) as "dataType",
      a.attnotnull as required, a.attidentity as identity, a.attgenerated as generated, a.attndims as dimensions,
      pg_get_expr(d.adbin,d.adrelid) as expression,
      case when a.attcollation <> t.typcollation then quote_ident(co.collname) end as collation
    from pg_class c join pg_attribute a on a.attrelid = c.oid join pg_type t on t.oid = a.atttypid
    left join pg_attrdef d on (d.adrelid,d.adnum) = (a.attrelid,a.attnum)
    left join pg_collation co on co.oid = a.attcollation
    where c.relnamespace = to_regnamespace(${schema}) and c.relkind = 'r' and c.relname <> ${LEDGER_TABLE}
      and a.attnum > 0 and not a.attisdropped order by c.relname collate "C", a.attnum`;
  for (const {name} of tables) {
    const declarations = columns.filter(c => c.table === name).map(c => {
      const collation = c.collation ? ` collate pg_catalog.${c.collation}` : "";
      let expression = "";
      if (c.identity) {
        const s = sequences.find(s => s.identity && s.ownerTable === name && s.ownerColumn === c.name);
        if (!s || !["a","d"].includes(c.identity)) unsupported("identity sequence");
        expression = ` generated ${c.identity === "a" ? "always" : "by default"} as identity (sequence name ${ident(s.name)} ${s.options})`;
      } else if (c.generated) {
        if (c.generated !== "s" || !c.expression) unsupported("generated column");
        expression = ` generated always as (${c.expression}) stored`;
      } else if (c.expression !== null) expression = ` default ${c.expression}`;
      return `${ident(c.name)} ${c.dataType}${"[]".repeat(Math.max(0,c.dimensions - 1))}${collation}${expression}${c.required ? " not null" : ""}`;
    });
    append("table",name,`create table ${ident(name)} (${declarations.join(", ")})`);
  }
  for (const s of sequences) if (!s.identity && s.ownerTable && s.ownerColumn) append("ownership",s.name,
    `alter sequence ${ident(s.name)} owned by ${ident(s.ownerTable)}.${ident(s.ownerColumn)}`);

  const constraints = await tx<{ table: string; name: string; definition: string; kind: string; validated: boolean }[]>`
    select r.relname as "table", c.conname as name, pg_get_constraintdef(c.oid, true) as definition,
      c.contype as kind, c.convalidated as validated from pg_constraint c join pg_class r on r.oid = c.conrelid
    where r.relnamespace = to_regnamespace(${schema}) and r.relname <> ${LEDGER_TABLE}
    order by (c.contype = 'f'), r.relname collate "C", c.conname collate "C"`;
  const appendConstraint = (c: (typeof constraints)[number]) => {
    if (!["p","u","f","c","x"].includes(c.kind) || (!c.validated && !c.definition.endsWith(" NOT VALID"))) unsupported("constraint");
    append("constraint",c.name,`alter table ${ident(c.table)} add constraint ${ident(c.name)} ${c.definition}`);
  };
  constraints.filter(c => c.kind !== "f").forEach(appendConstraint);
  const indexes = await tx<{ name: string; prefix: string; relativePrefix: string; definition: string }[]>`
    select x.relname as name, format('CREATE %sINDEX %I ON %I.%I USING ',
      case when i.indisunique then 'UNIQUE ' else '' end, x.relname, ${schema}::text, r.relname) as prefix,
      format('CREATE %sINDEX %I ON %I USING ',
      case when i.indisunique then 'UNIQUE ' else '' end, x.relname, r.relname) as "relativePrefix",
      pg_get_indexdef(x.oid) as definition
    from pg_index i join pg_class r on r.oid = i.indrelid join pg_class x on x.oid = i.indexrelid
    where r.relnamespace = to_regnamespace(${schema}) and r.relname <> ${LEDGER_TABLE}
      and not exists(select 1 from pg_constraint c where c.conindid = x.oid and c.contype in ('p','u','x'))
    order by x.relname collate "C"`;
  for (const x of indexes) {
    // pg_get_indexdef always qualifies the indexed table. Rewrite its fixed
    // header only, never touch expression or predicate strings.
    if (!x.definition.startsWith(x.prefix)) unsupported("index definition");
    append("index", x.name, x.relativePrefix + x.definition.slice(x.prefix.length));
  }
  constraints.filter(c => c.kind === "f").forEach(appendConstraint);

  const views = await tx<{ name: string; definition: string; dependencies: string[]; columns: string[] }[]>`
    select v.relname as name, pg_get_viewdef(v.oid,false) as definition,
      array(select a.attname::text from pg_attribute a where a.attrelid = v.oid
        and a.attnum > 0 and not a.attisdropped order by a.attnum) as columns,
      array(select distinct r.relname::text from pg_rewrite w join pg_depend d
        on d.classid = 'pg_rewrite'::regclass and d.objid = w.oid and d.refclassid = 'pg_class'::regclass
        join pg_class r on r.oid = d.refobjid and r.relkind = 'v' and r.oid <> v.oid
        where w.ev_class = v.oid) as dependencies
    from pg_class v where v.relnamespace = to_regnamespace(${schema}) and v.relkind = 'v'
    order by v.relname collate "C"`;
  const emitted = new Set<string>();
  while (emitted.size < views.length) {
    const initial = emitted.size;
    for (const v of views) if (!emitted.has(v.name) && v.dependencies.every(d => emitted.has(d))) {
      append("view",v.name,`create view ${ident(v.name)} (${v.columns.map(ident).join(", ")}) as ${v.definition}`);
      emitted.add(v.name);
    }
    if (initial === emitted.size) unsupported("view dependency");
  }
  return objects;
}
