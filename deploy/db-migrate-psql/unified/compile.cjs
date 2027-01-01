// Build only. No parser or user-supplied SQL templates in the runtime image.
const {parse} = require('libpg-query');
const fs = require('node:fs');
const {join} = require('node:path');
const {createHash} = require('node:crypto');
const logical = 'teamclu_platform_function_owner';
const sha = data => createHash('sha256').update(data).digest('hex');

function requireThat(ok, why) {
  if (!ok) throw Error(why);
}

function names(parts) {
  return parts.map(({String: s}) => {
    requireThat(/^[a-z_][a-z0-9_]*$/.test(s.sval), 'use simple lowercase identifiers');
    return s.sval;
  }).join('.');
}

function signature(path, params) {
  const name = names(path);
  requireThat(/^(amux|public)\.[a-z_0-9]+$/.test(name), 'expected qualified business function');
  const args = (params || []).flatMap(({FunctionParameter: p}) => {
    if (['FUNC_PARAM_OUT', 'FUNC_PARAM_TABLE'].includes(p.mode)) return [];
    const t = p.argType;
    requireThat(!t.pct_type && !t.setof && t.names, 'unsupported input type');
    return [names(t.names) + (t.arrayBounds ? '[]' : '')];
  });
  return name + '(' + args.join(',') + ')';
}

function classify(stmt, sql) {
  const {CreateFunctionStmt: f, GrantStmt: g, CommentStmt: c} = stmt;
  const type = Object.keys(stmt)[0];
  requireThat(!['TransactionStmt','VariableSetStmt','AlterFunctionStmt','AlterOwnerStmt',
    'GrantRoleStmt','CreateRoleStmt','AlterRoleStmt','DropRoleStmt'].includes(type),
    'unsupported control or ownership change: ' + type);
  if (f) {
    requireThat(!f.is_procedure, 'procedure requires separate review');
    const definer = f.options?.some(o => o.DefElem.defname === 'security' &&
      o.DefElem.arg.Boolean.boolval) || false;
    requireThat(f.replace || !definer, 'new definer requires explicit review');
    return {op: f.replace ? 'replace' : 'create', sig: signature(f.funcname, f.parameters), definer, sql};
  }
  const obj = g || c;
  const roles = g?.grantees?.map(r => r.RoleSpec.rolename) || [];
  const reverse = roles.includes(logical);
  requireThat(!roles.includes('teamclu_dev_platform_function_owner'), 'use logical function owner');
  if (['OBJECT_ROUTINE','OBJECT_PROCEDURE'].includes(obj?.objtype))
    throw Error('use explicit FUNCTION signature');
  if (obj?.objtype !== 'OBJECT_FUNCTION') {
    requireThat(!reverse, 'logical role restricted to function EXECUTE');
    return {op:'ordinary', sql};
  }
  requireThat(!g || (g.targtype === 'ACL_TARGET_OBJECT' && g.objects?.length === 1),
    'split function grants/revokes into one signature per statement');
  const target = (g ? g.objects[0] : c.object).ObjectWithArgs;
  requireThat(target && !target.args_unspecified, 'missing function signature');
  const sig = signature(target.objname, target.objfuncargs);
  if (reverse) {
    requireThat(roles.length === 1 && g.privileges?.length === 1 &&
      g.privileges[0].AccessPriv.priv_name === 'execute' && !g.grant_option &&
      !g.grantor && g.behavior === 'DROP_RESTRICT', 'only plain EXECUTE to function owner');
    // Reconstruct from the exact parsed signature, never substitute in SQL text.
    return {op:g.is_grant ? 'give' : 'take', sig};
  }
  return {op:g ? 'acl' : 'comment', sig, sql};
}

async function compile(bytes) {
  const source = bytes.toString('utf8');
  requireThat(!source.includes('\0') && Buffer.from(source).equals(bytes), 'invalid UTF-8 or NUL');
  const {stmts} = await parse(source);
  return stmts.map(({stmt,stmt_location:start=0,stmt_len:len}) => {
    // libpg_query offsets are byte offsets, including when comments contain Chinese.
    const sql = bytes.subarray(start, len ? start+len : undefined).toString('utf8');
    return classify(stmt, sql);
  });
}

async function main(dir, out) {
  const inventory = path => fs.readFileSync(path,'utf8').trim().split('\n').map(l=>l.split('  '));
  const history = new Map(inventory(join(__dirname,'legacy.sha256')).map(([h,f])=>[f,h]));
  fs.mkdirSync(out);
  const manifest = [];
  for (const [hash,file] of inventory(join(dir,'migrations.sha256'))) {
    if (history.has(file)) {
      requireThat(history.get(file) === hash, 'historical source drift: '+file);
      continue;
    }
    try {
      const bytes = fs.readFileSync(join(dir,file));
      requireThat(sha(bytes) === hash, 'input drift');
      const plan = JSON.stringify({file,hash,steps:await compile(bytes)})+'\n';
      fs.writeFileSync(join(out,file+'.json'),plan);
      manifest.push(sha(plan)+'  '+file+'.json\n');
    } catch (e) { throw Error(file+': '+e.message); }
  }
  fs.writeFileSync(join(out,'outputs.sha256'),manifest.join(''));
}
module.exports = {compile};
if (require.main === module) main(...process.argv.slice(2)).catch(e=>{console.error(e.message);process.exitCode=1;});
